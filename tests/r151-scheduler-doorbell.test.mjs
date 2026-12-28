import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * R151 layer 3 — one atomic scheduler tool (`list_host_load`) plus the one-shot capacity doorbell.
 *
 * Everything is exercised against the REAL HostLoadService (pure elastic engine + 20s local
 * reservations) with only the host boundary faked: in-memory facts snapshots, the public agents
 * list, a controllable clock, injected timers and a captured wake sender. No workspace metadata or
 * legacy telemetry transport is involved anywhere.
 */

const load = async () => {
  const [{ createHostLoadService }, schedulerModule, toolModule, { crossHostOrchestratorSettingsSchema }] = await Promise.all([
    import("../server/host-load.ts"),
    import("../server/doorbell-scheduler.ts"),
    import("../server/host-load-tool.ts"),
    import("../shared/settings.ts"),
  ]);
  return { createHostLoadService, ...schedulerModule, ...toolModule, crossHostOrchestratorSettingsSchema };
};

const T0 = 1_900_000_000_000;
const COMPANY = "pc-company";
const HOME = "pc-home";
const LOCAL = "pc-local";
const A = "ctrl-a";
const B = "ctrl-b";

function facts(serverId, label, overrides = {}) {
  return {
    serverId,
    hostname: `${label}-host`,
    platform: "win32",
    cpuCores: 8,
    cpuUsageRatio: 0.1,
    cpuUsedCores: 0.8,
    cpuPercent: 10,
    cpuReady: true,
    totalMemMB: 65536,
    availMemMB: 40000,
    usedMemMB: 25536,
    memUsageRatio: 25536 / 65536,
    memPercent: 39,
    containerCapped: false,
    capacityState: "open",
    cpuAvg60s: 0.1,
    runningCount: 0,
    dshRunningCount: 0,
    sampledAt: T0,
    ...overrides,
  };
}

async function harness(options = {}) {
  const mod = await load();
  const clock = { now: options.now ?? T0, ticks: 0 };
  const timers = new Map();
  const setTimer = (cb, ms) => {
    const id = ++clock.ticks;
    timers.set(id, { at: clock.now + Math.max(0, ms), cb });
    return id;
  };
  const clearTimer = (id) => { timers.delete(id); };
  const sends = [];
  const defaultSends = [];
  const errors = [];
  const inspections = new Map();
  const factsByServer = {
    [COMPANY]: facts(COMPANY, "公司-pc"),
    [HOME]: facts(HOME, "家-pc"),
    [LOCAL]: facts(LOCAL, "本机主控"),
    ...(options.facts ?? {}),
  };
  const factsFailures = new Set(options.factsFailures ?? []);
  let factsReads = 0;
  const factsReadsByServer = new Map();
  const agentsByServer = { [COMPANY]: [], [HOME]: [], [LOCAL]: [], ...(options.agents ?? {}) };
  const offline = new Set(options.offline ?? []);
  const targetHosts = options.targetHosts ?? [
    { label: "公司-pc", serverId: COMPANY, os: "windows" },
    { label: "家-pc", serverId: HOME, os: "windows" },
  ];
  const settings = mod.crossHostOrchestratorSettingsSchema.parse({
    enabled: true,
    controllerLabel: "本机主控",
    targetHosts,
    ...(options.settings ?? {}),
  });
  const selfApi = {
    agents: {
      list: async () => ({ entries: agentsByServer[LOCAL].map((agent) => ({ agent })), pageInfo: { hasMore: false } }),
    },
  };
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: LOCAL, label: "本机主控" },
        hosts: targetHosts.map((target) => ({
          serverId: target.serverId,
          label: target.label,
          enabled: true,
          status: offline.has(target.serverId) ? "offline" : "online",
        })),
      }),
      client: async (serverId) => {
        if (offline.has(serverId)) throw new Error(`host ${serverId} offline`);
        return {
          agents: {
            list: async () => ({ entries: (agentsByServer[serverId] ?? []).map((agent) => ({ agent })), pageInfo: { hasMore: false } }),
          },
          dispose: async () => {},
        };
      },
    },
    agents: {
      ...selfApi.agents,
      ref: (agentId) => ({
        refresh: async () => {
          const inspection = inspections.get(agentId);
          if (inspection) return { agent: inspection.archived ? { id: agentId, archivedAt: new Date(clock.now).toISOString(), status: "closed" } : { id: agentId, status: inspection.status ?? "idle", title: inspection.title ?? "主控" } };
          return { agent: { id: agentId, status: "idle", title: "主控" } };
        },
        send: async (text, sendOptions) => {
          defaultSends.push({ agentId, text, options: sendOptions });
          return { ok: true };
        },
      }),
    },
  };
  const service = mod.createHostLoadService({
    getSettings: () => settings,
    now: () => clock.now,
    readHostFacts: async ({ serverId }) => {
      factsReads += 1;
      factsReadsByServer.set(serverId, (factsReadsByServer.get(serverId) ?? 0) + 1);
      if (factsFailures.has(serverId)) throw new Error(`facts rpc failed for ${serverId}`);
      return { ...factsByServer[serverId], sampledAt: clock.now };
    },
  });
  const scheduler = mod.createDoorbellScheduler({
    service,
    now: () => clock.now,
    // Unit tests never touch the real plugin data dir unless they explicitly opt into a temp dir.
    dataDir: options.dataDir === undefined ? null : options.dataDir,
    setTimer,
    clearTimer,
    getRole: () => options.role ?? "controller",
    logError: (line) => errors.push(line),
    ...(options.sendWake ? { sendWake: options.sendWake(sends, clock) } : {}),
    ...(options.inspectController
      ? { inspectController: options.inspectController(clock, inspections) }
      : options.inspectController === null
        ? {}
        : {
            inspectController: async (_paseo, agentId) => {
              const inspection = inspections.get(agentId);
              if (!inspection) return { alive: false, archived: true };
              if (inspection.archived) return { alive: false, archived: true };
              return { alive: true, archived: false, status: inspection.status ?? "idle", title: inspection.title ?? null };
            },
          }),
  });
  scheduler.attachPaseo(paseo);
  const tool = mod.createListHostLoadTool({ service, scheduler });
  const ctx = (agentId, title = agentId === A ? "主控A" : "主控B") => ({
    agent: { id: agentId, title, provider: "claude", workspaceId: null, parentAgentId: null, cwd: "/e", background: false, metadata: {} },
    paseo,
    signal: new AbortController().signal,
  });
  const call = (input, agentId = A, title) => tool.execute(input, ctx(agentId, title));
  const mutate = (serverId, overrides) => Object.assign(factsByServer[serverId], overrides);
  const idle = async (agentId, at = clock.now) => {
    clock.now = at;
    scheduler.noteControllerTurnEnded(agentId);
    // The delivery gate intentionally waits for idle >= 2s; advance the fake clock past that window.
    clock.now = at + 2_000;
  };
  const beat = async () => {
    scheduler.attachPaseo(paseo);
    await scheduler.beat(paseo);
  };
  return {
    mod, clock, timers, sends, defaultSends, errors, inspections, factsByServer, agentsByServer,
    settings, service, scheduler, tool, paseo, ctx, call, mutate, idle, beat,
    factsFailures,
    get factsReads() { return factsReads; },
    factsReadsFor(serverId) { return factsReadsByServer.get(serverId) ?? 0; },
    setFactsFailure(serverId, failing) { if (failing) factsFailures.add(serverId); else factsFailures.delete(serverId); },
    setNow(value) { clock.now = value; },
    dispose() { scheduler.dispose(); service.dispose(); },
  };
}

const capturedWake = (sends) => async (input) => {
  sends.push({ ...input });
  return { ok: true };
};

function labelOf(outcome) {
  return outcome.structuredContent?.doorbell ?? null;
}

test("R151 tool: top-level hostPolicy filters query, 20s claim and waitKey bell by registered label or serverId", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    const byLabel = await h.call({ hostPolicy: { include: ["公司-pc"] }, claim: true, waitKey: "R141" });
    assert.equal(byLabel.isError, undefined);
    const sc = byLabel.structuredContent;
    assert.deepEqual(sc.hosts.map((host) => host.serverId), [COMPANY], "query result is filtered by top-level policy");
    assert.deepEqual(sc.recommendedOrder.map((host) => host.serverId), [COMPANY]);
    assert.equal(sc.claim.granted, true);
    assert.equal(sc.claim.serverId, COMPANY, "claim never leaks to a non-matching host");
    assert.equal(h.scheduler.getDoorbells().length, 0, "available match means no doorbell is armed");
    assert.equal(h.service.getActiveReservations().length, 1);
    assert.equal(h.service.getActiveReservations()[0].serverId, COMPANY);

    const byServerId = await h.call({ hostPolicy: { exclude: [HOME] } });
    assert.deepEqual(byServerId.structuredContent.hosts.map((host) => host.serverId), [COMPANY], "exclude normalizes serverId to the registered host");
    const none = await h.call({ hostPolicy: { include: ["不存在的机器"] } });
    assert.equal(none.isError, undefined);
    assert.equal(none.structuredContent.hosts.length, 0);
    assert.equal(none.structuredContent.recommendedOrder.length, 0);
  } finally {
    h.dispose();
  }
});

test("R151 tool: waitKey bell is bound to the identical hostPolicy and never rings for a non-matching free host", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    // 公司-pc lacks capacity while 家-pc is wide open.
    h.mutate(COMPANY, { availMemMB: 3000, memPercent: 89, runningCount: 0 });
    h.mutate(HOME, { availMemMB: 50000, runningCount: 0 });
    const armed = await h.call({ weight: "heavy", hostPolicy: { include: [COMPANY] }, waitKey: "R141", waitLabel: "R141 共享母版 r4" });
    assert.equal(armed.isError, undefined);
    assert.equal(labelOf(armed)?.action, "armed");
    assert.equal(h.scheduler.getDoorbells().length, 1);
    await h.idle(A);
    await h.beat();
    await h.beat();
    assert.equal(h.sends.length, 0, "家-pc being free must never ring a 公司-pc-only bell");
    assert.equal(h.scheduler.getDoorbells().length, 1);

    // Natural hardware recovery on 公司-pc needs two consecutive beats.
    h.mutate(COMPANY, { availMemMB: 40000, memPercent: 39 });
    await h.beat();
    assert.equal(h.sends.length, 0, "one beat of hardware recovery is not enough");
    await h.beat();
    assert.equal(h.sends.length, 1, "second consecutive beat rings");
    assert.equal(h.sends[0].controllerAgentId, A);
    assert.deepEqual(h.sends[0].waitKeys, ["R141"]);
    assert.ok(h.sends[0].text.includes("R141"));
    assert.ok(h.sends[0].text.includes("R141 共享母版 r4"));
    assert.ok(h.sends[0].hostLabels.includes("公司-pc"));
    assert.equal(h.scheduler.getDoorbells().length, 0, "fired bell is consumed exactly once");
    await h.beat();
    assert.equal(h.sends.length, 1, "one-shot bell never rings twice");
  } finally {
    h.dispose();
  }
});

test("R151 requireZeroDsh: only hosts with dshRunningCount === 0 are admissible and can satisfy a bell", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    h.mutate(COMPANY, { dshRunningCount: 2, runningCount: 2 });
    h.mutate(HOME, { dshRunningCount: 0, runningCount: 0 });
    const direct = await h.call({ weight: "normal", requireZeroDsh: true, claim: true });
    assert.equal(direct.structuredContent.claim.granted, true);
    assert.equal(direct.structuredContent.claim.serverId, HOME);
    assert.deepEqual(direct.structuredContent.recommendedOrder.map((host) => host.serverId), [HOME]);
    const companyView = direct.structuredContent.hosts.find((host) => host.serverId === COMPANY);
    assert.equal(companyView.admitted, false, "a host running DSH is reported but not admissible");
    assert.equal(companyView.dshRunningCount, 2);
    h.dispose();

    const g = await harness({ sendWake: capturedWake });
    try {
      // Both hosts full for normal tasks; only 公司-pc is a DSH zero-window candidate later.
      g.mutate(COMPANY, { runningCount: 1, dshRunningCount: 1, availMemMB: 3000, memPercent: 85 });
      g.mutate(HOME, { runningCount: 0, dshRunningCount: 1, availMemMB: 40000 });
      const armed = await g.call({ requireZeroDsh: true, waitKey: "R-ZERO", waitLabel: "零 DSH 升级窗口" });
      assert.equal(labelOf(armed)?.action, "armed");
      await g.idle(A);
      await g.beat();
      assert.equal(g.sends.length, 0, "家-pc has DSH running and 公司-pc is still full");
      // DSH session on 公司-pc ends: running count drops -> edge event -> immediate same-beat ring.
      g.mutate(COMPANY, { runningCount: 0, dshRunningCount: 0, availMemMB: 40000, memPercent: 39 });
      await g.beat();
      assert.equal(g.sends.length, 1, "session-exit edge rings immediately without two hardware beats");
      assert.deepEqual(g.sends[0].waitKeys, ["R-ZERO"]);
      assert.equal(g.scheduler.getDoorbells().length, 0);
    } finally {
      g.dispose();
    }
  } finally {
    h.dispose();
  }
});

test("R151 claim + waitKey: claim atomically clears only the caller's same waitKey; other keys and other controllers survive", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    // No capacity anywhere: arm three bells.
    h.mutate(COMPANY, { availMemMB: 3000 });
    h.mutate(HOME, { availMemMB: 3000 });
    assert.equal(labelOf(await h.call({ waitKey: "R141" }, A))?.action, "armed");
    assert.equal(labelOf(await h.call({ waitKey: "R138" }, A))?.action, "armed");
    assert.equal(labelOf(await h.call({ waitKey: "R141" }, B))?.action, "armed");
    assert.equal(h.scheduler.getDoorbells().length, 3);

    // Capacity appears; claim R141 for A. Only (A,R141) is removed.
    h.mutate(COMPANY, { availMemMB: 40000 });
    h.mutate(HOME, { availMemMB: 40000 });
    const claimed = await h.call({ claim: true, waitKey: "R141", weight: "light" }, A);
    assert.equal(claimed.isError, undefined);
    assert.equal(claimed.structuredContent.claim.granted, true);
    assert.equal(labelOf(claimed)?.action, "not_needed");
    let remaining = h.scheduler.getDoorbells();
    assert.deepEqual(remaining.map((bell) => `${bell.controllerAgentId}:${bell.waitKey}`).sort(), [`${A}:R138`, `${B}:R141`]);

    // Plain available query with waitKey also clears only the same key and never arms.
    const plain = await h.call({ waitKey: "R138" }, A);
    assert.equal(labelOf(plain)?.action, "not_needed");
    remaining = h.scheduler.getDoorbells();
    assert.deepEqual(remaining.map((bell) => `${bell.controllerAgentId}:${bell.waitKey}`), [`${B}:R141`]);
    assert.equal(h.service.getActiveReservations().filter((r) => r.serverId === COMPANY).length, 1, "the 20s claim lock remains active");
  } finally {
    h.dispose();
  }
});

test("R151 limit: each controller keeps at most 4 distinct waitKeys; refresh is idempotent and the 5th is a structured error that preserves all existing bells", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    h.mutate(COMPANY, { availMemMB: 3000 });
    h.mutate(HOME, { availMemMB: 3000 });
    for (const key of ["K1", "K2", "K3", "K4"]) {
      const result = await h.call({ waitKey: key, waitLabel: `任务 ${key}` }, A);
      assert.equal(labelOf(result)?.action, "armed");
    }
    const fifth = await h.call({ waitKey: "K5", waitLabel: "第五个" }, A);
    assert.equal(fifth.isError, true);
    assert.equal(labelOf(fifth)?.ok, false);
    assert.equal(labelOf(fifth)?.code, "DOORBELL_LIMIT");
    assert.equal(h.scheduler.getDoorbells().filter((bell) => bell.controllerAgentId === A).length, 4);
    assert.equal(h.scheduler.getDoorbells().some((bell) => bell.waitKey === "K5"), false);
    assert.deepEqual(h.scheduler.getDoorbells().filter((bell) => bell.controllerAgentId === A).map((bell) => bell.waitKey), ["K1", "K2", "K3", "K4"]);

    // Idempotent refresh of an existing key is allowed even at the cap and does not create a duplicate.
    const refreshed = await h.call({ waitKey: "K2", waitLabel: "任务 K2 新标题", hostPolicy: { exclude: [HOME] } }, A);
    assert.equal(refreshed.isError, undefined);
    assert.equal(labelOf(refreshed)?.action, "refreshed");
    const k2 = h.scheduler.getDoorbells().filter((bell) => bell.controllerAgentId === A && bell.waitKey === "K2");
    assert.equal(k2.length, 1);
    assert.equal(k2[0].label, "任务 K2 新标题");
    assert.deepEqual(k2[0].hostPolicy.exclude, [HOME]);
    assert.equal(h.scheduler.getDoorbells().filter((bell) => bell.controllerAgentId === A).length, 4);

    // Another controller has its own independent quota.
    const other = await h.call({ waitKey: "K5" }, B);
    assert.equal(labelOf(other)?.action, "armed");
    assert.equal(h.scheduler.getDoorbells().filter((bell) => bell.controllerAgentId === B).length, 1);
  } finally {
    h.dispose();
  }
});

test("R151 one-shot + 60s cooldown: re-arming the same waitKey is allowed but cannot ring again inside 60 seconds", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    // 公司-pc is full because of its running session memory buffer.
    h.mutate(COMPANY, { runningCount: 1, availMemMB: 3000 });
    h.mutate(HOME, { availMemMB: 3000 });
    const first = await h.call({ waitKey: "R141", waitLabel: "R141", hostPolicy: { include: [COMPANY] } });
    assert.equal(labelOf(first)?.action, "armed");
    await h.idle(A);
    // Running session ends -> count drops 1 -> 0 on the next beat is a target edge: immediate ring.
    h.mutate(COMPANY, { runningCount: 0, availMemMB: 40000 });
    const tRing1 = h.clock.now;
    await h.beat();
    assert.equal(h.sends.length, 1);
    assert.equal(h.scheduler.getDoorbells().length, 0);

    // Re-arm same key immediately while the host is full again.
    h.mutate(COMPANY, { availMemMB: 3000 });
    h.clock.now = tRing1 + 5_000;
    const again = await h.call({ waitKey: "R141", waitLabel: "R141 retry", hostPolicy: { include: [COMPANY] } });
    assert.equal(labelOf(again)?.action, "armed", "same key may be armed again inside the cooldown");
    await h.idle(A);
    // Hardware recovery by two beats inside the cooldown: bell stays armed, nothing is sent.
    h.clock.now = tRing1 + 10_000;
    h.mutate(COMPANY, { availMemMB: 40000 });
    await h.beat();
    await h.beat();
    assert.equal(h.sends.length, 1, "60s same-key cooldown suppresses a second ring");
    assert.equal(h.scheduler.getDoorbells().length, 1, "suppressed bell is not lost");
    // At cooldown expiry the still-armed bell rings once.
    h.clock.now = tRing1 + 60_001;
    await h.beat();
    assert.equal(h.sends.length, 2);
    assert.deepEqual(h.sends[1].waitKeys, ["R141"]);
    assert.equal(h.scheduler.getDoorbells().length, 0);
  } finally {
    h.dispose();
  }
});

test("R151 FIFO + same-beat merge: one freed host slot wakes only the earliest matching controller once, merging all its satisfied bells", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    // 公司-pc full by running session memory; 家-pc also without capacity so only one slot will free.
    h.mutate(COMPANY, { runningCount: 1, availMemMB: 3000 });
    h.mutate(HOME, { availMemMB: 3000 });
    assert.equal(labelOf(await h.call({ waitKey: "R141", waitLabel: "A-first" }, A))?.action, "armed");
    assert.equal(labelOf(await h.call({ waitKey: "R138", waitLabel: "A-second" }, A))?.action, "armed");
    assert.equal(labelOf(await h.call({ waitKey: "R139", waitLabel: "B-waiter" }, B))?.action, "armed");
    await h.idle(A);
    await h.idle(B);
    // Only 公司-pc frees one slot via session exit edge.
    h.mutate(COMPANY, { runningCount: 0, availMemMB: 40000 });
    await h.beat();
    assert.equal(h.sends.length, 1, "one slot produces exactly one wake message");
    assert.equal(h.sends[0].controllerAgentId, A, "earliest armed matching controller wins");
    assert.deepEqual(h.sends[0].waitKeys, ["R141", "R138"], "all of A's simultaneously satisfied bells merge into one message");
    assert.ok(h.sends[0].text.includes("R141") && h.sends[0].text.includes("R138"));
    let remaining = h.scheduler.getDoorbells();
    assert.deepEqual(remaining.map((bell) => `${bell.controllerAgentId}:${bell.waitKey}`), [`${B}:R139`], "merged bells are all consumed; later controller stays armed on the single slot");
    // Another slot frees on 家-pc (two beats: baseline sees its running session, then the exit edge).
    h.mutate(HOME, { runningCount: 1, availMemMB: 3000 });
    await h.beat();
    await h.idle(B);
    h.mutate(HOME, { runningCount: 0, availMemMB: 40000 });
    await h.beat();
    assert.equal(h.sends.length, 2);
    assert.equal(h.sends[1].controllerAgentId, B);
    assert.deepEqual(h.sends[1].waitKeys, ["R139"]);
    assert.equal(h.scheduler.getDoorbells().length, 0);
  } finally {
    h.dispose();
  }
});

test("R151 debounce: pure hardware recovery requires two consecutive beats, while a real session-exit edge rings immediately", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    // Hardware-only refusal: CPU average is high, running counts never change.
    h.mutate(COMPANY, { cpuAvg60s: 0.72, cpuPercent: 72, cpuUsageRatio: 0.72 });
    h.mutate(HOME, { availMemMB: 3000 });
    assert.equal(labelOf(await h.call({ waitKey: "HW", hostPolicy: { include: [COMPANY] } }))?.action, "armed");
    await h.idle(A);
    await h.beat();
    assert.equal(h.sends.length, 0);
    // CPU average naturally falls back below admit threshold.
    h.mutate(COMPANY, { cpuAvg60s: 0.2, cpuPercent: 20, cpuUsageRatio: 0.2 });
    await h.beat();
    assert.equal(h.sends.length, 0, "first satisfied hardware beat only arms the streak");
    const pending = h.scheduler.getDoorbells();
    assert.equal(pending.length, 1);
    // Non-beat evaluations must not count as extra consecutive beats.
    await h.scheduler.evaluateNow(h.paseo);
    assert.equal(h.sends.length, 0);
    await h.beat();
    assert.equal(h.sends.length, 1, "second consecutive satisfied beat rings");
    assert.deepEqual(h.sends[0].waitKeys, ["HW"]);
    h.dispose();

    // Edge-only: the very first beat that observes a running-count drop rings immediately.
    const g = await harness({ sendWake: capturedWake });
    try {
      g.mutate(COMPANY, { runningCount: 2, availMemMB: 3000 });
      g.mutate(HOME, { availMemMB: 3000 });
      assert.equal(labelOf(await g.call({ waitKey: "EDGE", hostPolicy: { include: [COMPANY] } }))?.action, "armed");
      await g.idle(A);
      await g.beat();
      assert.equal(g.sends.length, 0);
      g.mutate(COMPANY, { runningCount: 1, availMemMB: 3000 }); // still not enough memory, count dropped -> streak not satisfied
      await g.beat();
      assert.equal(g.sends.length, 0);
      g.mutate(COMPANY, { runningCount: 0, availMemMB: 40000 });
      await g.beat();
      assert.equal(g.sends.length, 1, "session-exit edge bypasses the two-beat hardware debounce");
      assert.deepEqual(g.sends[0].waitKeys, ["EDGE"]);
    } finally {
      g.dispose();
    }
  } finally {
    h.dispose();
  }
});

test("R151 delivery gate: only alive, non-archived controllers idle for >=2s receive a queued (never interrupt) wake", async () => {
  const h = await harness();
  try {
    h.mutate(COMPANY, { runningCount: 1, availMemMB: 3000 });
    h.mutate(HOME, { availMemMB: 3000 });
    const armed = await h.call({ waitKey: "IDLE" });
    assert.equal(labelOf(armed)?.action, "armed");
    // Capacity appears while the controller is still executing the tool/turn.
    h.mutate(COMPANY, { runningCount: 0, availMemMB: 40000 });
    await h.beat();
    assert.equal(h.defaultSends.length, 0, "never wake a running controller");
    assert.equal(h.scheduler.getDoorbells().length, 1);
    // Turn ends -> idle clock starts now.
    h.scheduler.noteControllerTurnEnded(A);
    const idleAt = h.clock.now;
    h.clock.now = idleAt + 1_999;
    await h.beat();
    assert.equal(h.defaultSends.length, 0, "idle 1.999s is not enough");
    // User chats with the controller: starting a new turn must not clear the bell or deliver during it.
    h.scheduler.noteControllerTurnStarted(A, "主控A");
    h.clock.now = idleAt + 2_500;
    await h.beat();
    assert.equal(h.defaultSends.length, 0, "a new user turn keeps the bell safe and undelivered");
    assert.equal(h.scheduler.getDoorbells().length, 1);
    h.scheduler.noteControllerTurnEnded(A);
    const idleAt2 = h.clock.now;
    h.clock.now = idleAt2 + 2_000;
    await h.beat();
    assert.equal(h.defaultSends.length, 1);
    const sent = h.defaultSends[0];
    assert.equal(sent.agentId, A);
    assert.equal(sent.options.activeTurnBehavior, "queue", "delivery must queue and never interrupt/steer");
    assert.match(String(sent.options.messageId), /^cho-doorbell-/);
    assert.ok(sent.text.includes("IDLE"));
    assert.equal(h.scheduler.getDoorbells().length, 0);
  } finally {
    h.dispose();
  }
});

test("R151 no collateral clearing: chatting, other waitKeys, other controllers and explicit clear only touch their own bells", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    h.mutate(COMPANY, { availMemMB: 3000 });
    h.mutate(HOME, { availMemMB: 3000 });
    for (const [agent, key] of [[A, "R1"], [A, "R2"], [B, "R1"]]) {
      assert.equal(labelOf(await h.call({ waitKey: key }, agent))?.action, "armed");
    }
    h.scheduler.noteControllerTurnStarted(A, "主控A");
    h.scheduler.noteControllerTurnEnded(A);
    await h.beat();
    assert.equal(h.scheduler.getDoorbells().length, 3, "user chat never clears unrelated bells");

    // Plain query without waitKey is read-only.
    const plain = await h.call({});
    assert.equal(labelOf(plain), null, "a plain query carries no doorbell mutation result");
    assert.equal(h.scheduler.getDoorbells().length, 3);

    const clearedOne = await h.call({ clearWaitKey: "R1" }, A);
    assert.equal(labelOf(clearedOne)?.action, "cleared");
    assert.deepEqual(h.scheduler.getDoorbells().map((bell) => `${bell.controllerAgentId}:${bell.waitKey}`).sort(), [`${A}:R2`, `${B}:R1`]);
    // Cross-controller cancellation is impossible: A's "*" clears only A.
    const clearedAll = await h.call({ clearWaitKey: " * " }, A);
    assert.equal(labelOf(clearedAll)?.action, "cleared_all");
    assert.deepEqual(h.scheduler.getDoorbells().map((bell) => `${bell.controllerAgentId}:${bell.waitKey}`), [`${B}:R1`]);
    // Control RPC semantics are also owner-scoped.
    assert.equal(h.scheduler.cancelDoorbell(A, "R1"), false);
    assert.equal(h.scheduler.cancelDoorbell(A, "*"), false);
    assert.equal(h.scheduler.getDoorbells().length, 1);
    assert.equal(h.scheduler.cancelDoorbell(B, "R1"), true);
    assert.equal(h.scheduler.getDoorbells().length, 0);
  } finally {
    h.dispose();
  }
});

test("R151 validation: waitKey is a trimmed non-empty <=64 char key, waitLabel is sanitized and bounded, invalid requests never arm", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    h.mutate(COMPANY, { availMemMB: 3000 });
    h.mutate(HOME, { availMemMB: 3000 });
    for (const bad of ["", "   ", "x".repeat(65), "bad\nkey"]) {
      const result = await h.call({ waitKey: bad });
      assert.equal(result.isError, true, `invalid key ${JSON.stringify(bad)} must error`);
      assert.equal(labelOf(result)?.ok, false);
      assert.equal(labelOf(result)?.code, "INVALID_WAIT_KEY");
    }
    assert.equal(h.scheduler.getDoorbells().length, 0);
    const longLabel = `R151 共享母版 C:\\Users\\Alice\\secret\\token.txt ${"长".repeat(120)}`;
    const ok = await h.call({ waitKey: "  R151  ", waitLabel: longLabel });
    assert.equal(ok.isError, undefined);
    assert.equal(labelOf(ok)?.action, "armed");
    const bell = h.scheduler.getDoorbells()[0];
    assert.equal(bell.waitKey, "R151", "key is trimmed");
    assert.ok(Array.from(bell.label).length <= 80, `label is bounded to 80 chars, got ${Array.from(bell.label).length}`);
    assert.equal(bell.label.includes("C:\\Users\\Alice"), false, "waitLabel is redacted before storing/display");
    assert.equal(/secret[\\/]token/.test(bell.label), false);
  } finally {
    h.dispose();
  }
});

test("R151 timeout: an alive controller is told once when its bell waited 60 minutes; archived/disappeared owners are cleaned silently", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    h.mutate(COMPANY, { availMemMB: 3000 });
    h.mutate(HOME, { availMemMB: 3000 });
    assert.equal(labelOf(await h.call({ waitKey: "OLD-A", waitLabel: "老任务A" }, A))?.action, "armed");
    assert.equal(labelOf(await h.call({ waitKey: "OLD-B", waitLabel: "老任务B" }, B))?.action, "armed");
    await h.idle(A);
    await h.idle(B);
    h.scheduler.noteControllerGone(B); // archived controller: silent cleanup
    await h.beat();
    assert.equal(h.sends.length, 0, "not expired yet");
    h.clock.now += 60 * 60 * 1000;
    await h.beat();
    assert.equal(h.sends.length, 1, "only the alive idle controller receives one timeout notice");
    assert.equal(h.sends[0].controllerAgentId, A);
    assert.equal(h.sends[0].kind, "timeout");
    assert.deepEqual(h.sends[0].waitKeys, ["OLD-A"]);
    assert.ok(h.sends[0].text.includes("OLD-A") && h.sends[0].text.includes("老任务A"));
    assert.ok(h.sends[0].text.includes("60"));
    assert.equal(h.sends[0].activeTurnBehavior, "queue");
    assert.equal(h.scheduler.getDoorbells().length, 0, "timed-out bell removed; archived owner cleaned without noise");
    h.clock.now += 60_000;
    await h.beat();
    assert.equal(h.sends.length, 1, "terminal timeout notice is sent exactly once");
  } finally {
    h.dispose();
  }
});

test("R151 timeout while running: an alive but busy owner keeps its overdue bell and receives the single timeout notice only after returning to idle >=2s", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    h.mutate(COMPANY, { availMemMB: 3000 });
    h.mutate(HOME, { availMemMB: 3000 });
    await h.call({ waitKey: "LATE", waitLabel: "超时任务" }, A);
    // Controller never becomes idle: still running at expiry.
    h.clock.now += 60 * 60 * 1000;
    await h.beat();
    assert.equal(h.sends.length, 0, "do not deliver timeout notice while controller is running");
    assert.equal(h.scheduler.getDoorbells().length, 1, "overdue bell is not silently dropped");
    h.scheduler.noteControllerTurnEnded(A);
    const idleAt = h.clock.now;
    h.clock.now = idleAt + 1_000;
    await h.beat();
    assert.equal(h.sends.length, 0);
    h.clock.now = idleAt + 2_000;
    await h.beat();
    assert.equal(h.sends.length, 1);
    assert.equal(h.sends[0].kind, "timeout");
    assert.deepEqual(h.sends[0].waitKeys, ["LATE"]);
    assert.ok(h.sends[0].text.includes("超时任务"));
    assert.equal(h.scheduler.getDoorbells().length, 0);
  } finally {
    h.dispose();
  }
});

test("R151 pause gate: doorbellPaused stops all wakes without losing armed bells, and resume re-evaluates real capacity", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    h.mutate(COMPANY, { runningCount: 1, availMemMB: 3000 });
    h.mutate(HOME, { availMemMB: 3000 });
    await h.call({ waitKey: "PAUSED" }, A);
    await h.idle(A);
    h.mutate(COMPANY, { runningCount: 0, availMemMB: 40000 });
    h.scheduler.setPaused(true);
    await h.beat();
    await h.beat();
    assert.equal(h.sends.length, 0, "paused gate suppresses wake even though capacity is available");
    assert.equal(h.scheduler.getDoorbells().length, 1, "paused gate never silently loses the bell");
    // Still paused after real time passes.
    h.clock.now += 30_000;
    await h.beat();
    assert.equal(h.sends.length, 0);
    h.scheduler.setPaused(false);
    await h.beat();
    assert.equal(h.sends.length, 1, "resume re-evaluates current real capacity and delivers the preserved bell");
    assert.deepEqual(h.sends[0].waitKeys, ["PAUSED"]);
    assert.equal(h.scheduler.getDoorbells().length, 0);
  } finally {
    h.dispose();
  }
});

test("R151 persistence: paused + active bells survive restart through atomic tmp+rename state, no bodies/credentials, archived owners pruned on restore", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cho-r151-state-"));
  const first = await harness({ dataDir: dir, sendWake: capturedWake });
  const second = { dispose() {} };
  try {
    first.mutate(COMPANY, { availMemMB: 3000 });
    first.mutate(HOME, { availMemMB: 3000 });
    const secretish = "R152 私有任务 token=abc123456 C:\\Users\\Alice\\private\\file.txt";
    assert.equal(labelOf(await first.call({ waitKey: "R152", waitLabel: secretish, hostPolicy: { include: [COMPANY] }, requireZeroDsh: true, weight: "normal" }, A, "主控A"))?.action, "armed");
    assert.equal(labelOf(await first.call({ waitKey: "R153", waitLabel: "R153 家机任务", hostPolicy: { exclude: [COMPANY] } }, B, "主控B"))?.action, "armed");
    first.scheduler.setPaused(true);
    const files = readdirSync(dir);
    assert.deepEqual(files, ["scheduler-state.json"], "only the final state file remains, no temp leftovers");
    const raw = readFileSync(join(dir, "scheduler-state.json"), "utf8");
    const persisted = JSON.parse(raw);
    assert.equal(persisted.version, 1);
    assert.equal(persisted.doorbellPaused, true);
    assert.equal(persisted.doorbells.length, 2);
    assert.deepEqual(Object.keys(persisted.doorbells[0]).sort(), ["armedAt", "controllerAgentId", "controllerTitle", "hostPolicy", "label", "requireZeroDsh", "seq", "waitKey", "weight"].sort());
    assert.equal(persisted.doorbells[0].waitKey, "R152");
    assert.equal(persisted.doorbells[0].controllerAgentId, A);
    assert.equal(persisted.doorbells[0].controllerTitle, "主控A");
    assert.equal(persisted.doorbells[0].weight, "normal");
    assert.equal(persisted.doorbells[0].requireZeroDsh, true);
    assert.equal(persisted.doorbells[0].label.includes("C:\\Users\\Alice"), false, "no raw private path is persisted");
    assert.equal(persisted.doorbells[0].label.includes("abc123456"), false, "no credential is persisted");
    assert.ok(raw.length < 1200, `state stays tiny (${raw.length} bytes) and contains no message body`);
    first.dispose();

    // Restart: new service/scheduler instance on the same directory recovers paused + bells.
    const mod = await load();
    let now = first.clock.now;
    const factsByServer = {
      [COMPANY]: facts(COMPANY, "公司-pc", { availMemMB: 40000, runningCount: 0 }),
      [HOME]: facts(HOME, "家-pc", { availMemMB: 40000, runningCount: 0 }),
      [LOCAL]: facts(LOCAL, "本机主控"),
    };
    const settings = mod.crossHostOrchestratorSettingsSchema.parse({
      enabled: true,
      targetHosts: [
        { label: "公司-pc", serverId: COMPANY, os: "windows" },
        { label: "家-pc", serverId: HOME, os: "windows" },
      ],
    });
    const paseo = {
      hosts: {
        list: async () => ({ self: { serverId: LOCAL }, hosts: [{ serverId: COMPANY, enabled: true, status: "online" }, { serverId: HOME, enabled: true, status: "online" }] }),
        client: async (serverId) => ({ agents: { list: async () => ({ entries: [] }) }, dispose: async () => {} }),
      },
      agents: { list: async () => ({ entries: [] }), ref: () => ({ send: async () => ({}) }) },
    };
    const service = mod.createHostLoadService({
      getSettings: () => settings,
      now: () => now,
      readHostFacts: async ({ serverId }) => ({ ...factsByServer[serverId], sampledAt: now }),
    });
    const sends = [];
    const scheduler = mod.createDoorbellScheduler({
      service,
      now: () => now,
      dataDir: dir,
      setTimer: () => 1,
      clearTimer: () => {},
      getRole: () => "controller",
      sendWake: async (input) => { sends.push({ ...input }); return { ok: true }; },
      inspectController: async (_paseo, agentId) => {
        if (agentId === A) return { alive: false, archived: true };
        return { alive: true, archived: false, status: "idle", title: "主控B" };
      },
    });
    Object.assign(second, { scheduler, service, dispose() { scheduler.dispose(); service.dispose(); } });
    assert.equal(scheduler.getDoorbells().length, 2, "restored from disk before any new tool call");
    assert.equal(scheduler.isPaused(), true);
    scheduler.attachPaseo(paseo);
    await scheduler.restore(paseo);
    assert.deepEqual(scheduler.getDoorbells().map((bell) => `${bell.controllerAgentId}:${bell.waitKey}`), [`${B}:R153`], "archived controller is pruned on restore");
    const afterPrune = JSON.parse(readFileSync(join(dir, "scheduler-state.json"), "utf8"));
    assert.equal(afterPrune.doorbells.length, 1);
    assert.equal(afterPrune.doorbellPaused, true);

    // Still paused after restart: no wake until explicitly resumed, then the restored bell rings.
    scheduler.setPaused(false);
    scheduler.noteControllerTurnEnded(B);
    now += 2_000;
    await scheduler.beat(paseo);
    // Restored runtime has no local memory of earlier hardware beats: pure hardware admission
    // still earns its two consecutive beats after restart.
    if (sends.length === 0) {
      now += 1_000;
      await scheduler.beat(paseo);
    }
    assert.equal(sends.length, 1, "restored bell becomes live after resume");
    assert.equal(sends[0].agentId ?? sends[0].controllerAgentId, B);
    assert.deepEqual(sends[0].waitKeys, ["R153"]);
    assert.equal(scheduler.getDoorbells().length, 0);
    const finalState = JSON.parse(readFileSync(join(dir, "scheduler-state.json"), "utf8"));
    assert.equal(finalState.doorbells.length, 0);
    assert.equal(finalState.doorbellPaused, false);

    // Corrupt state degrades to a clean empty state instead of crashing plugin startup.
    writeFileSync(join(dir, "scheduler-state.json"), "{not json", "utf8");
    const recovered = mod.createDoorbellScheduler({ service, now: () => now, dataDir: dir, setTimer: () => 1, clearTimer: () => {}, logError: () => {} });
    assert.equal(recovered.getDoorbells().length, 0);
    assert.equal(recovered.isPaused(), false);
    recovered.dispose();
  } finally {
    first.dispose();
    second.dispose();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("R151 wake text: merged capacity wake is concise, lists each waitKey/waitLabel and the matched host", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    h.mutate(COMPANY, { runningCount: 1, availMemMB: 3000 });
    h.mutate(HOME, { availMemMB: 3000 });
    await h.call({ waitKey: "R160", waitLabel: "母版合并" }, A);
    await h.call({ waitKey: "R161", waitLabel: "补丁验收" }, A);
    await h.idle(A);
    h.mutate(COMPANY, { runningCount: 0, availMemMB: 40000 });
    await h.beat();
    assert.equal(h.sends.length, 1);
    const text = h.sends[0].text;
    assert.ok(text.length <= 400, `wake text stays concise: ${text.length}`);
    for (const needle of ["一次性", "R160", "母版合并", "R161", "补丁验收", "公司-pc", "list_host_load"]) {
      assert.ok(text.includes(needle), `wake text must include ${needle}: ${text}`);
    }
  } finally {
    h.dispose();
  }
});

test("R151 view: server single source returns deterministic role, full physical host fields, stable statusText/statusTone and exact summaryLine forms", async () => {
  const localTargets = [
    { label: "本机主控", serverId: LOCAL, os: "windows" },
    { label: "公司-pc", serverId: COMPANY, os: "windows" },
    { label: "家-pc", serverId: HOME, os: "windows" },
  ];
  const h = await harness({ targetHosts: localTargets, sendWake: capturedWake });
  try {
    h.mutate(COMPANY, { runningCount: 2, dshRunningCount: 1, cpuAvg60s: 0.22 });
    h.mutate(HOME, { runningCount: 0, dshRunningCount: 0 });
    const view = await h.scheduler.buildView(h.paseo);
    assert.equal(view.version, 1);
    assert.equal(view.role, "controller");
    assert.equal(view.doorbellPaused, false);
    assert.ok(!Number.isNaN(Date.parse(view.generatedAt)));
    assert.equal(view.summaryLine, "当前无任务被主机资源卡住 · 2 个会话在跑（其余受前置/同仓约束，见需求胶囊）");
    assert.deepEqual(view.doorbells, []);
    const byId = new Map(view.hosts.map((host) => [host.serverId, host]));
    const local = byId.get(LOCAL);
    const company = byId.get(COMPANY);
    const home = byId.get(HOME);
    assert.ok(local && company && home, "all registered targets are present");
    assert.equal(local.isLocal, true);
    assert.equal(local.isController, true);
    assert.equal(local.statusText, "主控机");
    assert.equal(local.statusTone, "controller");
    assert.equal(company.isLocal, false);
    assert.equal(company.isController, false);
    assert.equal(company.online, true);
    assert.equal(company.runningCount, 2);
    assert.equal(company.dshRunningCount, 1);
    assert.equal(company.cpuReady, true);
    assert.equal(company.cpuPercent, 10);
    assert.equal(company.cpuAvg60s, 0.22);
    assert.equal(typeof company.cpuCores, "number");
    assert.equal(typeof company.cpuUsedCores, "number");
    assert.equal(typeof company.memPercent, "number");
    assert.equal(typeof company.memUsedGB, "number");
    assert.equal(typeof company.memTotalGB, "number");
    assert.equal(typeof company.availMemMB, "number");
    assert.equal(company.stale, false);
    assert.equal(company.error, null);
    // R196: CPU 78% remaining (>=40%) and ample memory => ok (可承接) directly from the single authority.
    assert.equal(company.statusText, "可承接 · 2 在跑");
    assert.equal(company.statusTone, "ok");
    assert.equal(home.statusText, "可承接 · 空闲");
    assert.equal(home.statusTone, "ok");
  } finally {
    h.dispose();
  }

  const zero = await harness({ sendWake: capturedWake });
  try {
    const view = await zero.scheduler.buildView(zero.paseo);
    assert.equal(view.summaryLine, "当前无任务被主机资源卡住 · 暂无运行中会话");
    assert.equal(view.hosts.every((host) => host.runningCount === 0), true);
  } finally {
    zero.dispose();
  }
});

test("R151 view status: cooling after claim, memory safety line, high CPU, RPC backoff, offline and pause summary are all deterministic server phrases without countdowns", async () => {
  // Cooling: once a real claim temporarily pushes projected remaining below 40% (45% - 12.5% = 32.5%), status shows 稍后再派 without ticking countdown in statusText.
  const cool = await harness({ sendWake: capturedWake });
  try {
    cool.mutate(COMPANY, { runningCount: 2, cpuAvg60s: 0.55, cpuPercent: 55, cpuUsageRatio: 0.55 });
    cool.mutate(HOME, { runningCount: 0 });
    const claimed = await cool.call({ claim: true, hostPolicy: { include: [COMPANY] } });
    assert.equal(claimed.structuredContent.claim.granted, true);
    const view = await cool.scheduler.buildView(cool.paseo);
    const company = view.hosts.find((host) => host.serverId === COMPANY);
    assert.equal(company.statusText, "稍后再派 · 2 在跑");
    assert.equal(company.statusTone, "cool");
    cool.clock.now += 1_234;
    const again = await cool.scheduler.buildView(cool.paseo);
    assert.equal(again.hosts.find((host) => host.serverId === COMPANY).statusText, company.statusText, "status phrase never counts down");
    assert.doesNotMatch(company.statusText, /剩|秒|s\b/);
  } finally {
    cool.dispose();
  }

  // High CPU average (72% used => 28% remaining => wait / 稍后再派).
  const cpu = await harness({ sendWake: capturedWake });
  try {
    cpu.mutate(COMPANY, { runningCount: 2, cpuAvg60s: 0.72, cpuPercent: 72, cpuUsageRatio: 0.72 });
    const view = await cpu.scheduler.buildView(cpu.paseo);
    const company = view.hosts.find((host) => host.serverId === COMPANY);
    assert.equal(company.statusText, "稍后再派 · 2 在跑");
    assert.equal(company.statusTone, "cool");
    assert.equal(company.cpuAvg60s, 0.72);
  } finally {
    cpu.dispose();
  }

  // Low physical memory (<10% or <3GB => red / 不可承接).
  const mem = await harness({ sendWake: capturedWake });
  try {
    mem.mutate(COMPANY, { runningCount: 3, availMemMB: 2800, usedMemMB: 62736, memPercent: 96 });
    const view = await mem.scheduler.buildView(mem.paseo);
    const company = view.hosts.find((host) => host.serverId === COMPANY);
    assert.equal(company.statusText, "不可承接 · 3 在跑");
    assert.equal(company.statusTone, "busy");
  } finally {
    mem.dispose();
  }

  // Remote facts RPC error enters a bounded backoff: reported as backing off and not hammered on every poll.
  const err = await harness({ sendWake: capturedWake });
  try {
    err.setFactsFailure(COMPANY, true);
    // R202: default read-only views are short-TTL cached; this regression explicitly forces fresh
    // scans to exercise the per-host facts backoff while healthy hosts keep being sampled.
    const first = await err.scheduler.buildView(err.paseo, { fresh: true });
    const failed = first.hosts.find((host) => host.serverId === COMPANY);
    assert.equal(failed.statusText, "报错退避中");
    assert.equal(failed.statusTone, "warn");
    assert.equal(failed.online, true);
    assert.ok(typeof failed.error === "string" && failed.error.length > 0, "sanitized error is exposed");
    assert.equal(failed.stale, true);
    const readsAfterFirst = err.factsReadsFor(COMPANY);
    const homeReadsAfterFirst = err.factsReadsFor(HOME);
    err.clock.now += 1_000;
    const second = await err.scheduler.buildView(err.paseo, { fresh: true });
    assert.equal(second.hosts.find((host) => host.serverId === COMPANY).statusText, "报错退避中");
    assert.equal(err.factsReadsFor(COMPANY), readsAfterFirst, "host in backoff is not queried again before its deadline");
    assert.equal(err.factsReadsFor(HOME), homeReadsAfterFirst + 1, "healthy hosts keep being sampled normally");
    assert.equal(second.hosts.find((host) => host.serverId === HOME).statusText, "可承接 · 空闲", "other hosts keep working");
    err.setFactsFailure(COMPANY, false);
    err.clock.now += 6_000;
    const recovered = await err.scheduler.buildView(err.paseo, { fresh: true });
    assert.equal(recovered.hosts.find((host) => host.serverId === COMPANY).statusText, "可承接 · 空闲");
  } finally {
    err.dispose();
  }

  // Offline host.
  const offline = await harness({ sendWake: capturedWake, offline: [COMPANY] });
  try {
    const view = await offline.scheduler.buildView(offline.paseo);
    const company = view.hosts.find((host) => host.serverId === COMPANY);
    assert.equal(company.online, false);
    assert.equal(company.statusText, "离线");
    assert.equal(company.statusTone, "offline");
  } finally {
    offline.dispose();
  }
});

test("R151 view summary + doorbells: pending count and FIFO rows with filterSummary/label/controllerTitle/armedAt; paused summary keeps waiting count", async () => {
  const h = await harness({ sendWake: capturedWake });
  try {
    h.mutate(COMPANY, { runningCount: 2, availMemMB: 3000 });
    h.mutate(HOME, { runningCount: 0, availMemMB: 3000 });
    assert.equal(labelOf(await h.call({ waitKey: "K-ANY", waitLabel: "任意任务" }, A, "主控A"))?.action, "armed");
    h.clock.now += 10;
    assert.equal(labelOf(await h.call({ waitKey: "K-ONLY", waitLabel: "只等家机", hostPolicy: { include: [HOME] } }, A, "主控A"))?.action, "armed");
    h.clock.now += 10;
    assert.equal(labelOf(await h.call({ waitKey: "K-EXCL", waitLabel: "排除家机", hostPolicy: { exclude: [HOME] } }, A, "主控A"))?.action, "armed");
    h.clock.now += 10;
    assert.equal(labelOf(await h.call({ waitKey: "K-ZERO", waitLabel: "零DSH窗口", requireZeroDsh: true }, B, "主控B"))?.action, "armed");
    h.clock.now += 10;
    assert.equal(labelOf(await h.call({ waitKey: "K-COMBO", waitLabel: "组合过滤", hostPolicy: { include: ["公司-pc"] }, requireZeroDsh: true }, B, "主控B"))?.action, "armed");
    const view = await h.scheduler.buildView(h.paseo);
    assert.equal(view.summaryLine, "5 项任务正等主机空位 · 2 个会话在跑");
    assert.equal(view.doorbells.length, 5);
    assert.deepEqual(view.doorbells.map((bell) => bell.waitKey), ["K-ANY", "K-ONLY", "K-EXCL", "K-ZERO", "K-COMBO"]);
    const summaries = Object.fromEntries(view.doorbells.map((bell) => [bell.waitKey, bell.filterSummary]));
    assert.equal(summaries["K-ANY"], "任意执行机");
    assert.equal(summaries["K-ONLY"], "仅家-pc");
    assert.equal(summaries["K-EXCL"], "排除家-pc");
    assert.equal(summaries["K-ZERO"], "需 0 个 DSH");
    assert.equal(summaries["K-COMBO"], "仅公司-pc · 需 0 个 DSH");
    const first = view.doorbells[0];
    assert.deepEqual(first, {
      waitKey: "K-ANY",
      controllerAgentId: A,
      controllerTitle: "主控A",
      label: "任意任务",
      filterSummary: "任意执行机",
      armedAt: T0,
    });
    assert.equal(view.doorbells[3].controllerAgentId, B);
    assert.equal(view.doorbells[3].controllerTitle, "主控B");
    assert.equal(view.doorbells[3].label, "零DSH窗口");
    assert.equal(view.doorbells[3].armedAt, T0 + 30);
    // Exact schema round trip.
    const shared = await import("../shared/scheduler.ts");
    assert.equal(shared.orchestratorViewSchema.safeParse(view).success, true);
  } finally {
    h.dispose();
  }

  const paused = await harness({ sendWake: capturedWake });
  try {
    paused.mutate(COMPANY, { runningCount: 2, availMemMB: 3000 });
    paused.mutate(HOME, { availMemMB: 3000 });
    await paused.call({ waitKey: "P1" });
    paused.scheduler.setPaused(true);
    const view = await paused.scheduler.buildView(paused.paseo);
    assert.equal(view.doorbellPaused, true);
    assert.equal(view.summaryLine, "自动唤醒已暂停 · 共 2 个会话在跑 · 1 项等待空位");
    assert.equal(view.doorbells.length, 1, "pausing never drops armed bells");
  } finally {
    paused.dispose();
  }

  const pausedEmpty = await harness({ sendWake: capturedWake });
  try {
    pausedEmpty.mutate(COMPANY, { runningCount: 3 });
    pausedEmpty.scheduler.setPaused(true);
    const view = await pausedEmpty.scheduler.buildView(pausedEmpty.paseo);
    assert.equal(view.summaryLine, "自动唤醒已暂停 · 共 3 个会话在跑");
  } finally {
    pausedEmpty.dispose();
  }
});

test("R151 role + control RPCs through index.server: deterministic controller/worker role, paused toggle persists and returns authoritative view, cancel is owner-scoped", async () => {
  const mod = await load();
  const dir = mkdtempSync(join(tmpdir(), "cho-r151-rpc-"));
  const previous = process.env.CHO_SCHEDULER_STATE_DIR;
  process.env.CHO_SCHEDULER_STATE_DIR = dir;
  const contribute = (await import("../index.server.ts")).default;
  const makeServer = (values) => {
    const handlers = new Map();
    const hooks = [];
    let listener = null;
    const state = { status: "ready", revision: "1", values };
    const settings = {
      read: async () => state,
      subscribe: (fn) => { listener = fn; return () => { listener = null; }; },
    };
    return {
      handlers, hooks,
      server: {
        registerSettings: () => settings,
        addHook: (name, handler) => { hooks.push({ name, handler }); return () => {}; },
        handle: (contract, handler) => { handlers.set(contract.name, handler); },
      },
      emit(nextValues) {
        const next = { ...state, revision: String(Number(state.revision) + 1), values: nextValues };
        state.values = next.values;
        listener?.(next);
      },
    };
  };
  const makePaseo = (selfId) => ({
    hosts: {
      list: async () => ({ self: { serverId: selfId, label: "本机" }, hosts: [] }),
      client: async () => { throw new Error("no remote targets in this test"); },
    },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  });
  let cleanupController = () => {};
  let cleanupWorker = () => {};
  try {
    const controllerSettings = mod.crossHostOrchestratorSettingsSchema.parse({
      enabled: true,
      controllerLabel: "本机主控",
      targetHosts: [{ label: "本机主控", serverId: LOCAL, os: "windows" }],
    });
    const c = makeServer(controllerSettings);
    cleanupController = contribute(c.server);
    for (const name of [
      "cross-host-orchestrator.get-host-resources",
      "cross-host-orchestrator.get-orchestrator-view",
      "cross-host-orchestrator.set-scheduler-control",
    ]) {
      assert.equal(typeof c.handlers.get(name), "function", `RPC ${name} is registered`);
    }
    const paseo = makePaseo(LOCAL);
    const viewHandler = c.handlers.get("cross-host-orchestrator.get-orchestrator-view");
    const controlHandler = c.handlers.get("cross-host-orchestrator.set-scheduler-control");
    const view = await viewHandler({}, { paseo });
    assert.equal(view.version, 1);
    assert.equal(view.role, "controller");
    assert.equal(view.doorbellPaused, false);
    assert.equal(view.hosts.length, 1);
    assert.equal(view.hosts[0].isLocal, true);
    assert.equal(view.hosts[0].isController, true);
    assert.equal(view.hosts[0].statusText, "主控机");
    assert.equal(view.hosts[0].statusTone, "controller");
    assert.equal(view.summaryLine, "当前无任务被主机资源卡住 · 暂无运行中会话");
    assert.equal((await viewHandler({}, { paseo })).hosts[0].statusText, "主控机", "role/status are deterministic across reads");

    const paused = await controlHandler({ action: "set_paused", paused: true }, { paseo });
    assert.equal(paused.doorbellPaused, true);
    assert.equal(paused.summaryLine, "自动唤醒已暂停 · 共 0 个会话在跑");
    assert.equal(JSON.parse(readFileSync(join(dir, "scheduler-state.json"), "utf8")).doorbellPaused, true);
    const resumed = await controlHandler({ action: "set_paused", paused: false }, { paseo });
    assert.equal(resumed.doorbellPaused, false);
    assert.equal(resumed.summaryLine, "当前无任务被主机资源卡住 · 暂无运行中会话");
    // Cancelling an unknown / non-owned bell is idempotent and never touches other state.
    const cancelled = await controlHandler({ action: "cancel_doorbell", controllerAgentId: "nobody", waitKey: "R141" }, { paseo });
    assert.equal(cancelled.version, 1);
    assert.deepEqual(cancelled.doorbells, []);
    // Invalid control inputs are rejected by the shared strict schema.
    const shared = await import("../shared/scheduler.ts");
    assert.equal(shared.setSchedulerControlInputSchema.safeParse({ action: "set_paused", paused: "yes" }).success, false);
    assert.equal(shared.setSchedulerControlInputSchema.safeParse({ action: "cancel_doorbell", controllerAgentId: "  ", waitKey: "R141" }).success, false);
    assert.equal(shared.setSchedulerControlInputSchema.safeParse({ action: "unknown" }).success, false);

    // A pure execution host with no controller configuration reports role worker deterministically.
    const workerSettings = mod.crossHostOrchestratorSettingsSchema.parse({ enabled: false, targetHosts: [] });
    const w = makeServer(workerSettings);
    cleanupWorker = contribute(w.server);
    const workerView = await w.handlers.get("cross-host-orchestrator.get-orchestrator-view")({}, { paseo: makePaseo("srv-worker") });
    assert.equal(workerView.version, 1);
    assert.equal(workerView.role, "worker");
    assert.deepEqual(workerView.doorbells, []);
    assert.equal(workerView.summaryLine, "当前无任务被主机资源卡住 · 暂无运行中会话");
  } finally {
    try { cleanupController(); } catch { /* best effort */ }
    try { cleanupWorker(); } catch { /* best effort */ }
    if (previous === undefined) delete process.env.CHO_SCHEDULER_STATE_DIR;
    else process.env.CHO_SCHEDULER_STATE_DIR = previous;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});
