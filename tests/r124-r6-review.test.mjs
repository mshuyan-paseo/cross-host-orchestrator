import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REQUIREMENT_WAKE_LEASE_METADATA_KEY,
  readRequirementWakeLeaseValue,
} from "../shared/requirement-wake.ts";
import { createHostTelemetryPublisher } from "../server/host-telemetry.ts";
import { createRequirementWakeLeaseCoordinator } from "../server/requirement-wake-lease.ts";

/**
 * R124 r6 止损升级最终封箱独立审查探针：根治 F-03（遥测迟到补偿闭包快照导致 unpause 后被旧 paused 反盖
 * 与 dispose 后幽灵物理写）与 F-04（未超时正常 pending 重断言跨 releaseAll/untrack+重新激活晚归覆盖新 seq，
 * 以及同类 untrack/disable 补清与正常 pending clear 跨重新激活重断言）。
 * 全部使用真实 pending 宏任务 deferred Promise（经 setTimeout 宏任务 resolve，绝不用同步 Promise.resolve）。
 * 先在未改动父 cdbd8d05 上跑出真实红基线落盘 logs/r6-red-baseline.log，再从不变量层统一根治转绿。
 */

const LEASE_KEY = REQUIREMENT_WAKE_LEASE_METADATA_KEY;
const BASE = 1_800_000_000_000;
const flush = async (rounds = 40) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setImmediate(r));
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function createDeferredMacro(onResolve) {
  let resolveRaw;
  const promise = new Promise((res) => { resolveRaw = res; });
  return {
    promise,
    resolveLater(ms = 10) {
      return new Promise((done) => {
        setTimeout(() => {
          const val = onResolve?.();
          resolveRaw(val);
          done();
        }, ms);
      });
    },
  };
}

function createSplitClock({ wall = BASE, mono = 10_000 } = {}) {
  let wallNow = wall;
  let monoNow = mono;
  let nextId = 1;
  const timers = new Map();
  return {
    wall: () => wallNow,
    mono: () => monoNow,
    setTimer: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { callback, due: monoNow + Math.max(0, ms) });
      return id;
    },
    clearTimer: (id) => { timers.delete(id); },
    advanceMono: (ms) => {
      const target = monoNow + Math.max(0, ms);
      for (;;) {
        let earliest = null;
        for (const [id, timer] of timers) {
          if (timer.due <= target && (earliest === null || timer.due < earliest.due)) earliest = { id, ...timer };
        }
        if (!earliest) break;
        monoNow = earliest.due;
        timers.delete(earliest.id);
        earliest.callback();
      }
      monoNow = target;
    },
    advanceBoth: (ms) => {
      const target = monoNow + Math.max(0, ms);
      for (;;) {
        let earliest = null;
        for (const [id, timer] of timers) {
          if (timer.due <= target && (earliest === null || timer.due < earliest.due)) earliest = { id, ...timer };
        }
        if (!earliest) break;
        const delta = earliest.due - monoNow;
        wallNow += delta;
        monoNow = earliest.due;
        timers.delete(earliest.id);
        earliest.callback();
      }
      const remaining = target - monoNow;
      wallNow += remaining;
      monoNow = target;
    },
  };
}

test("F-03a unpause 变体：旧 open 超时→paused 提交→unpause 写入 full 在途期间旧 open 迟到排队补偿→full 落盘后旧补偿绝不反盖回 paused，最终 committedState/lastPublished 均为 full 且 paused=false", async () => {
  const clock = createSplitClock({ wall: 1_720_000_000_000, mono: 10_000 });
  let wall = clock.wall();
  const feed = { busy: 100, idle: 900 };
  const cpu = () => [{ model: "test", speed: 1000, times: { user: feed.busy, nice: 0, sys: 0, idle: feed.idle, irq: 0 } }];
  let memoryMB = 20_000;
  let committedState = null;
  const commits = [];
  let interceptMode = "none"; // "open" | "full" | "none"
  const pendingOpen = [];
  const pendingFull = [];
  const logs = [];
  const transport = {
    async read() { return null; },
    write(_api, signal) {
      if (interceptMode === "open" && signal.state === "open") {
        interceptMode = "none";
        const d = createDeferredMacro(() => {
          committedState = signal.state;
          commits.push(signal.state);
          return true;
        });
        pendingOpen.push(d);
        return d.promise;
      }
      if (interceptMode === "full" && signal.state === "full") {
        interceptMode = "none";
        const d = createDeferredMacro(() => {
          committedState = signal.state;
          commits.push(signal.state);
          return true;
        });
        pendingFull.push(d);
        return d.promise;
      }
      // 常规物理写也经真实宏任务 deferred 落盘，模拟宿主异步写。
      return new Promise((res) => {
        setTimeout(() => {
          committedState = signal.state;
          commits.push(signal.state);
          res(true);
        }, 10);
      });
    },
  };
  const openSettings = { value: { hostRole: "interactive", paused: false } };
  const pausedSettings = { value: { hostRole: "interactive", paused: true } };
  const shared = {
    transport,
    now: () => wall,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    writeTimeoutMs: 100,
    sampleCpuTimes: cpu,
    sampleMemory: async () => ({ availMemMB: memoryMB, basis: "linux-memavailable", fallback: false }),
    getActivity: () => ({ runningCount: 0 }),
    logError: (line) => logs.push(line),
  };
  const openPublisher = createHostTelemetryPublisher({ ...shared, serverId: "srv-old-gen", getSettings: () => openSettings.value });
  const pausedPublisher = createHostTelemetryPublisher({ ...shared, serverId: "srv-new-gen", getSettings: () => pausedSettings.value });
  try {
    // 预热旧发布器到 ready/open。
    await openPublisher.sampleNow();
    for (let i = 0; i < 4; i += 1) {
      feed.busy += 30; feed.idle += 70; wall += 15_000;
      await openPublisher.sampleNow();
    }
    assert.equal(committedState, "open");
    commits.length = 0;

    // 1) 旧 open 挂起（真实 pending deferred），超 writeTimeoutMs=100 释放串行链。
    interceptMode = "open";
    memoryMB = 26_000;
    feed.busy += 30; feed.idle += 70; wall += 15_000;
    const oldOpenPromise = openPublisher.sampleNow();
    await flush(40);
    assert.equal(pendingOpen.length, 1, "old open physical write is hung in-flight");
    clock.advanceMono(100);
    await flush(60);

    // 2) 开启勿扰：paused 提交成功。
    const pausedRes = await pausedPublisher.onSettingsChanged();
    assert.equal(pausedRes.published, true);
    assert.equal(pausedRes.signal.state, "paused");
    assert.equal(committedState, "paused");
    assert.equal(pausedPublisher.lastPublished.state, "paused");
    assert.deepEqual(commits, ["paused"]);

    // 3) 用户关闭勿扰 unpause：写入 full（真实 pending deferred 占住串行链）。
    pausedSettings.value = { hostRole: "interactive", paused: false };
    interceptMode = "full";
    wall += 5_000;
    const unpausePromise = pausedPublisher.onSettingsChanged();
    await flush(40);
    assert.equal(pendingFull.length, 1, "unpause full write entered serial chain and is pending");

    // 4) 在 full 尚未落盘前，旧 open 经宏任务迟到 resolve → 物理落盘 open 并排入补偿（排在 full 之后）。
    await pendingOpen[0].resolveLater(10);
    await flush(60);
    assert.deepEqual(commits, ["paused", "open"]);

    // 5) 放行 unpause full 宏任务落盘 → 此时最新权威写 full 已物理落盘盖掉迟到 open。
    await pendingFull[0].resolveLater(10);
    const unpauseRes = await unpausePromise;
    assert.equal(unpauseRes.published, true);
    assert.equal(unpauseRes.signal.state, "full");

    // 6) 等待串行链后序补偿任务结算：必须动态复核 latestOkCompletionSeq > staleLateCompletionSeq 并跳过，绝不反盖回 paused！
    await delay(60);
    await flush(80);
    assert.equal(pausedSettings.value.paused, false);
    assert.equal(pausedPublisher.lastPublished.state, "full", "authoritative lastPublished must be full");
    assert.equal(committedState, "full", `stale compensation must not overwrite unpaused full back to paused; commits=${JSON.stringify(commits)}`);
    assert.deepEqual(commits, ["paused", "open", "full"], "no redundant or stale paused rewrite after newer full committed");
    void oldOpenPromise.catch(() => {});
  } finally {
    openPublisher.dispose();
    pausedPublisher.dispose();
    await delay(30);
    await flush();
  }

  // Subcase 2: unpause full 已先行落盘后，旧 open 才迟到覆盖 → 补偿必须动态读取最新权威 full 重发（而非旧 paused）。
  {
    const clock2 = createSplitClock({ wall: 1_720_000_000_000, mono: 10_000 });
    let wall2 = clock2.wall();
    const feed2 = { busy: 100, idle: 900 };
    const cpu2 = () => [{ model: "test", speed: 1000, times: { user: feed2.busy, nice: 0, sys: 0, idle: feed2.idle, irq: 0 } }];
    let mem2 = 20_000;
    let committed2 = null;
    const commits2 = [];
    let interceptOpen2 = false;
    const pendingOpen2 = [];
    const transport2 = {
      async read() { return null; },
      write(_api, signal) {
        if (interceptOpen2 && signal.state === "open") {
          interceptOpen2 = false;
          const d = createDeferredMacro(() => { committed2 = signal.state; commits2.push(signal.state); return true; });
          pendingOpen2.push(d);
          return d.promise;
        }
        return new Promise((res) => { setTimeout(() => { committed2 = signal.state; commits2.push(signal.state); res(true); }, 10); });
      },
    };
    const openS2 = { value: { hostRole: "interactive", paused: false } };
    const pausedS2 = { value: { hostRole: "interactive", paused: true } };
    const shared2 = {
      transport: transport2, now: () => wall2, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer,
      writeTimeoutMs: 100, sampleCpuTimes: cpu2,
      sampleMemory: async () => ({ availMemMB: mem2, basis: "linux-memavailable", fallback: false }),
      getActivity: () => ({ runningCount: 0 }), logError: () => {},
    };
    const openPub2 = createHostTelemetryPublisher({ ...shared2, serverId: "srv-old-2", getSettings: () => openS2.value });
    const pausedPub2 = createHostTelemetryPublisher({ ...shared2, serverId: "srv-new-2", getSettings: () => pausedS2.value });
    try {
      await openPub2.sampleNow();
      for (let i = 0; i < 4; i += 1) { feed2.busy += 30; feed2.idle += 70; wall2 += 15_000; await openPub2.sampleNow(); }
      commits2.length = 0;
      interceptOpen2 = true;
      mem2 = 26_000;
      feed2.busy += 30; feed2.idle += 70; wall2 += 15_000;
      const oldP = openPub2.sampleNow();
      await flush(40);
      clock2.advanceMono(100);
      await flush(60);
      await pausedPub2.onSettingsChanged();
      pausedS2.value = { hostRole: "interactive", paused: false };
      wall2 += 5_000;
      const unpauseR = await pausedPub2.onSettingsChanged();
      assert.equal(unpauseR.signal.state, "full");
      assert.deepEqual(commits2, ["paused", "full"]);
      // 现在旧 open 才迟到把 full 覆盖成 open → 必须动态按最新权威态 full 补偿恢复！
      await pendingOpen2[0].resolveLater(10);
      await delay(80);
      await flush(80);
      assert.equal(committed2, "full", `late open after committed full must compensate back to full, commits=${JSON.stringify(commits2)}`);
      assert.equal(pausedPub2.lastPublished.state, "full");
      void oldP.catch(() => {});
    } finally {
      openPub2.dispose();
      pausedPub2.dispose();
      await delay(30);
      await flush();
    }
  }
});

test("F-03b dispose 变体：补偿在 live 时排入未完成写之后→dispose()→前序写完成后绝不新启动任何物理 paused 写（含普通排队写 dispose 防护）", async () => {
  const clock = createSplitClock({ wall: 1_720_000_000_000, mono: 10_000 });
  let wall = clock.wall();
  const feed = { busy: 100, idle: 900 };
  const cpu = () => [{ model: "test", speed: 1000, times: { user: feed.busy, nice: 0, sys: 0, idle: feed.idle, irq: 0 } }];
  let memoryMB = 20_000;
  let committedState = null;
  let disposedFlag = false;
  const newPhysicalStartsAfterDispose = [];
  let interceptOpen = false;
  let interceptBlocker = false;
  const pendingOpen = [];
  const pendingBlocker = [];
  const transport = {
    async read() { return null; },
    write(_api, signal) {
      if (disposedFlag) newPhysicalStartsAfterDispose.push(signal.state);
      if (interceptOpen && signal.state === "open") {
        interceptOpen = false;
        const d = createDeferredMacro(() => { committedState = signal.state; return true; });
        pendingOpen.push(d);
        return d.promise;
      }
      if (interceptBlocker) {
        interceptBlocker = false;
        const d = createDeferredMacro(() => { committedState = signal.state; return true; });
        pendingBlocker.push(d);
        return d.promise;
      }
      return new Promise((res) => {
        setTimeout(() => { committedState = signal.state; res(true); }, 10);
      });
    },
  };
  const openSettings = { value: { hostRole: "interactive", paused: false } };
  const pausedSettings = { value: { hostRole: "interactive", paused: true } };
  const shared = {
    transport,
    now: () => wall,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    writeTimeoutMs: 100,
    sampleCpuTimes: cpu,
    sampleMemory: async () => ({ availMemMB: memoryMB, basis: "linux-memavailable", fallback: false }),
    getActivity: () => ({ runningCount: 0 }),
    logError: () => {},
  };
  const openPublisher = createHostTelemetryPublisher({ ...shared, serverId: "srv-old-dispose", getSettings: () => openSettings.value });
  const pausedPublisher = createHostTelemetryPublisher({ ...shared, serverId: "srv-new-dispose", getSettings: () => pausedSettings.value });
  try {
    await openPublisher.sampleNow();
    for (let i = 0; i < 4; i += 1) {
      feed.busy += 30; feed.idle += 70; wall += 15_000;
      await openPublisher.sampleNow();
    }
    // 1) 旧 open 挂起超时释放串行链。
    interceptOpen = true;
    memoryMB = 26_000;
    feed.busy += 30; feed.idle += 70; wall += 15_000;
    const oldOpenPromise = openPublisher.sampleNow();
    await flush(40);
    assert.equal(pendingOpen.length, 1);
    clock.advanceMono(100);
    await flush(60);

    // 2) pausedPublisher 提交 paused 成功。
    const pausedRes = await pausedPublisher.onSettingsChanged();
    assert.equal(pausedRes.published, true);
    assert.equal(committedState, "paused");

    // 3) 发起一笔前序未完成写占住串行链（真实 pending deferred），此时 pausedPublisher 仍 live。
    interceptBlocker = true;
    wall += 45_000; // 触发 idle_heartbeat
    const blockerPromise = pausedPublisher.sampleNow();
    await flush(40);
    assert.equal(pendingBlocker.length, 1, "preceding physical write occupies the serial chain");

    // 4) 同时再排一笔来自 openPublisher 的普通后续写，验证普通排队写在 dispose 后同样被跳过。
    memoryMB = 20_000;
    feed.busy += 30; feed.idle += 70; wall += 15_000;
    const queuedNormalPromise = openPublisher.sampleNow();
    await flush(40);

    // 5) 在 live 状态下放行旧 open 迟到 resolve → 补偿排入未完成写之后。
    await pendingOpen[0].resolveLater(10);
    await flush(60);

    // 6) 调用 dispose()，此后绝不得启动任何新的物理 transport.write！
    pausedPublisher.dispose();
    openPublisher.dispose();
    disposedFlag = true;

    // 7) 放行前序写，等待串行链排空。
    await pendingBlocker[0].resolveLater(10);
    await Promise.allSettled([blockerPromise, queuedNormalPromise, oldOpenPromise]);
    await delay(60);
    await flush(80);
    assert.deepEqual(
      newPhysicalStartsAfterDispose,
      [],
      `no physical transport.write may start after dispose(), got ${JSON.stringify(newPhysicalStartsAfterDispose)}`,
    );
  } finally {
    openPublisher.dispose();
    pausedPublisher.dispose();
    await delay(30);
    await flush();
  }
});

test("F-04a 跨 releaseAll + 重新 sync(active) 正常晚归重断言：pending 重断言 seq2 在 deadline 前正常 resolve 覆盖 seq3 → 立即标脏并异步重断言恢复 seq3，旧 seq2 过期时刻 metadataSeq=3、SW active=true、零双轨", async () => {
  const clock = createSplitClock({ wall: BASE, mono: 10_000 });
  const metadata = {};
  const pendingSeq1 = [];
  const pendingGhostNull = [];
  const pendingReassertSeq2 = [];
  let setCalls = 0;
  let hangNextNull = false;
  let hangNextReassertSeq2 = false;
  let delayReassertSeq3 = false;
  let seq3ReassertStarted = 0;
  const coord = createRequirementWakeLeaseCoordinator({
    instanceId: "cho-r6-f04a",
    ttlMs: 6_000, // half-TTL = 3000ms，writeTimeoutMs = 5000ms，精准验证 seq2 过期而 seq3 未到半 TTL
    now: clock.wall,
    wallNow: clock.wall,
    monotonicNow: clock.mono,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    writeTimeoutMs: 5_000,
    retryDelayMs: 60_000,
    writeMetadata: (agentId, patch) => {
      const lease = patch[LEASE_KEY];
      if (lease && lease.schema) {
        setCalls += 1;
        if (setCalls === 1) {
          const d = createDeferredMacro(() => { metadata[agentId] = structuredClone(patch); });
          pendingSeq1.push(d);
          return d.promise;
        }
        if (hangNextReassertSeq2 && lease.seq === 2) {
          hangNextReassertSeq2 = false;
          const d = createDeferredMacro(() => { metadata[agentId] = structuredClone(patch); });
          pendingReassertSeq2.push(d);
          return d.promise;
        }
        if (delayReassertSeq3 && lease.seq === 3) {
          seq3ReassertStarted += 1;
          return new Promise((res) => {
            setTimeout(() => { metadata[agentId] = structuredClone(patch); res(); }, 25);
          });
        }
        return new Promise((res) => {
          setTimeout(() => { metadata[agentId] = structuredClone(patch); res(); }, 10);
        });
      }
      if (hangNextNull) {
        hangNextNull = false;
        const d = createDeferredMacro(() => { delete metadata[agentId]?.[LEASE_KEY]; });
        pendingGhostNull.push(d);
        return d.promise;
      }
      return new Promise((res) => {
        setTimeout(() => { delete metadata[agentId]?.[LEASE_KEY]; res(); }, 10);
      });
    },
    log: () => {},
    logError: () => {},
  });
  try {
    // 1) seq1 挂起超时 → release → 迟到 seq1 触发挂起 ghost null → 重新 sync 写 seq2（heartbeatAt=BASE, leaseUntil=BASE+6000）。
    const s1 = coord.sync([{ agentId: "ctrl-a", status: "active" }]);
    await flush(40);
    assert.equal(pendingSeq1.length, 1);
    clock.advanceMono(5_000);
    await s1;
    await coord.release("ctrl-a");
    hangNextNull = true;
    await pendingSeq1[0].resolveLater(10);
    await flush(60);
    assert.equal(pendingGhostNull.length, 1);

    await coord.sync([{ agentId: "ctrl-a", status: "active" }]);
    assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 2);
    const seq2LeaseUntil = metadata["ctrl-a"]?.[LEASE_KEY]?.leaseUntil;
    assert.equal(seq2LeaseUntil, BASE + 6_000);

    // 2) 放行 ghost null 抹掉 seq2 → 触发 seq2 重断言（真实 pending deferred，未超时）。
    hangNextReassertSeq2 = true;
    await pendingGhostNull[0].resolveLater(10);
    await flush(60);
    assert.equal(pendingReassertSeq2.length, 1, "reassert seq2 is pending in-flight");
    assert.equal(coord.hasActiveLease("ctrl-a"), false, "dirty seq2 is not active while reassert is pending");

    // 3) 推进 4000ms（严格小于 writeTimeoutMs=5000ms，pendingReassertSeq2 绝未超时！）后 releaseAll + 重新 sync(active) 写 seq3。
    clock.advanceBoth(4_000);
    await coord.releaseAll();
    await coord.sync([{ agentId: "ctrl-a", status: "active" }]);
    assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 3);
    assert.equal(coord.hasActiveLease("ctrl-a"), true);
    assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 3);
    assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.leaseUntil, BASE + 10_000);

    // 4) 放行旧 pending 重断言 seq2（deadline 前正常 resolve，late===false！）→ 物理将 metadata 覆盖回旧 seq2。
    delayReassertSeq3 = true;
    await pendingReassertSeq2[0].resolveLater(10);
    await flush(20);
    // 刚落盘瞬间：seq3 尚未完成重断言前，内存门禁必须立即标脏降为 false（零脑裂）。
    assert.equal(coord.hasActiveLease("ctrl-a"), false, "stale normal-resolved set seq2 must immediately mark seq3 dirty (no split-brain)");

    // 等待真实宏任务重断言 seq3 完成。
    await delay(80);
    await flush(80);
    assert.equal(seq3ReassertStarted, 1, "exactly one singleflight reassert of seq3 must be issued");
    assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 3, "durable metadata restored to seq3");
    assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 3);
    assert.equal(coord.hasActiveLease("ctrl-a"), true);

    // 5) 推进到旧 seq2 精确过期时刻（BASE + 6000，且仍早于 seq3 半 TTL BASE + 7000，不会靠续租掩盖）。
    clock.advanceBoth(2_000);
    await flush(60);
    assert.equal(clock.wall(), seq2LeaseUntil);
    const durable = metadata["ctrl-a"]?.[LEASE_KEY];
    assert.ok(durable, "durable lease exists at old seq2 expiry");
    assert.equal(durable.seq, 3, "metadataSeq stays 3 (restored by F-04 invariant, not left as expired seq2)");
    const swRead = readRequirementWakeLeaseValue(durable, "ctrl-a", clock.wall());
    assert.equal(swRead.active, true, "real SW reader still sees active:true at old seq2 expiry (zero double-track)");
    assert.equal(coord.hasActiveLease("ctrl-a"), true);
  } finally {
    coord.dispose();
    await delay(40);
    await flush();
  }
});

test("F-04b 同类扩展：pending set 尚未超时期间 untrack/disable 仍补清 {KEY:null} 不留幽灵租约；pending clear 跨重新激活写 seq2 后正常 resolve 同样触发重断言恢复 seq2", async () => {
  // Subcase 1: untrack (release) + re-sync(active) 跨未超时 pending 重断言（与 F-04a 同源但走单主控代际路径）。
  {
    const clock = createSplitClock({ wall: BASE, mono: 10_000 });
    const metadata = {};
    const pendingSeq1 = [];
    const pendingGhostNull = [];
    const pendingReassertSeq2 = [];
    let setCalls = 0;
    let hangNextNull = false;
    let hangNextReassertSeq2 = false;
    const coord = createRequirementWakeLeaseCoordinator({
      instanceId: "cho-r6-f04b-untrack-resync",
      ttlMs: 6_000,
      now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono,
      setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      writeTimeoutMs: 5_000, retryDelayMs: 60_000,
      writeMetadata: (agentId, patch) => {
        const lease = patch[LEASE_KEY];
        if (lease && lease.schema) {
          setCalls += 1;
          if (setCalls === 1) {
            const d = createDeferredMacro(() => { metadata[agentId] = structuredClone(patch); });
            pendingSeq1.push(d);
            return d.promise;
          }
          if (hangNextReassertSeq2 && lease.seq === 2) {
            hangNextReassertSeq2 = false;
            const d = createDeferredMacro(() => { metadata[agentId] = structuredClone(patch); });
            pendingReassertSeq2.push(d);
            return d.promise;
          }
          return new Promise((res) => { setTimeout(() => { metadata[agentId] = structuredClone(patch); res(); }, 10); });
        }
        if (hangNextNull) {
          hangNextNull = false;
          const d = createDeferredMacro(() => { delete metadata[agentId]?.[LEASE_KEY]; });
          pendingGhostNull.push(d);
          return d.promise;
        }
        return new Promise((res) => { setTimeout(() => { delete metadata[agentId]?.[LEASE_KEY]; res(); }, 10); });
      },
      log: () => {}, logError: () => {},
    });
    try {
      const s1 = coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      await flush(40);
      clock.advanceMono(5_000);
      await s1;
      await coord.release("ctrl-a");
      hangNextNull = true;
      await pendingSeq1[0].resolveLater(10);
      await flush(60);
      await coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      hangNextReassertSeq2 = true;
      await pendingGhostNull[0].resolveLater(10);
      await flush(60);
      assert.equal(pendingReassertSeq2.length, 1);

      clock.advanceBoth(2_000); // < 5000ms deadline
      await coord.release("ctrl-a");
      await coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 3);
      assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 3);

      await pendingReassertSeq2[0].resolveLater(10);
      await delay(80);
      await flush(80);
      assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 3, "untrack+resync variant must also reassert seq3 after normal-resolved stale seq2");
      assert.equal(coord.hasActiveLease("ctrl-a"), true);
    } finally {
      coord.dispose();
      await delay(40);
      await flush();
    }
  }

  // Subcase 2: untrack / disable 在正常 pending 重断言尚未超时期间发生（无重新激活），正常 resolve 后必须补清 {KEY:null} 不留幽灵租约。
  for (const mode of ["untrack", "disable"]) {
    const clock = createSplitClock({ wall: BASE, mono: 10_000 });
    const metadata = {};
    const pendingSeq1 = [];
    const pendingGhostNull = [];
    const pendingReassertSeq2 = [];
    let setCalls = 0;
    let hangNextNull = false;
    let hangNextReassertSeq2 = false;
    let failCleanupOnce = true; // 模拟失效瞬间首次清理失败触发 retryAt，验证新落盘幽灵立即清除 retryAt 补清
    const coord = createRequirementWakeLeaseCoordinator({
      instanceId: `cho-r6-f04b-ghost-${mode}`,
      now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono,
      setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      writeTimeoutMs: 5_000, retryDelayMs: 60_000,
      writeMetadata: (agentId, patch) => {
        const lease = patch[LEASE_KEY];
        if (lease && lease.schema) {
          setCalls += 1;
          if (setCalls === 1) {
            const d = createDeferredMacro(() => { metadata[agentId] = structuredClone(patch); });
            pendingSeq1.push(d);
            return d.promise;
          }
          if (hangNextReassertSeq2 && lease.seq === 2) {
            hangNextReassertSeq2 = false;
            const d = createDeferredMacro(() => { metadata[agentId] = structuredClone(patch); });
            pendingReassertSeq2.push(d);
            return d.promise;
          }
          return new Promise((res) => { setTimeout(() => { metadata[agentId] = structuredClone(patch); res(); }, 10); });
        }
        if (hangNextNull) {
          hangNextNull = false;
          const d = createDeferredMacro(() => { delete metadata[agentId]?.[LEASE_KEY]; });
          pendingGhostNull.push(d);
          return d.promise;
        }
        if (failCleanupOnce && pendingReassertSeq2.length > 0) {
          failCleanupOnce = false;
          return new Promise((_, rej) => { setTimeout(() => rej(new Error("transient cleanup failure")), 10); });
        }
        return new Promise((res) => { setTimeout(() => { delete metadata[agentId]?.[LEASE_KEY]; res(); }, 10); });
      },
      log: () => {}, logError: () => {},
    });
    try {
      const s1 = coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      await flush(40);
      clock.advanceMono(5_000);
      await s1;
      await coord.release("ctrl-a");
      hangNextNull = true;
      await pendingSeq1[0].resolveLater(10);
      await flush(60);
      await coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      hangNextReassertSeq2 = true;
      await pendingGhostNull[0].resolveLater(10);
      await flush(60);
      assert.equal(pendingReassertSeq2.length, 1);

      clock.advanceBoth(1_000); // 未超时！
      if (mode === "untrack") await coord.release("ctrl-a");
      else await coord.releaseAll();

      // 放行未超时的 pending 重断言 seq2（late===false）→ 物理把已停用/已 untrack 主控写脏成有效租约！
      await pendingReassertSeq2[0].resolveLater(10);
      await delay(80);
      await flush(80);
      assert.equal(metadata["ctrl-a"]?.[LEASE_KEY], undefined, `${mode}: normal-resolved pending set after ${mode} must be cleaned with {KEY:null}, no ghost lease`);
      assert.equal(coord.hasActiveLease("ctrl-a"), false);
    } finally {
      coord.dispose();
      await delay(40);
      await flush();
    }
  }

  // Subcase 3: 正常 pending clear（未超时 clearGhost）跨重新激活写 seq2 后正常 resolve 同样触发重断言恢复 seq2。
  {
    const clock = createSplitClock({ wall: BASE, mono: 10_000 });
    const metadata = {};
    const pendingSeq1 = [];
    const pendingGhostNull = [];
    let setCalls = 0;
    let hangNextNull = false;
    const coord = createRequirementWakeLeaseCoordinator({
      instanceId: "cho-r6-f04b-clear-cross",
      now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono,
      setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      writeTimeoutMs: 5_000, retryDelayMs: 60_000,
      writeMetadata: (agentId, patch) => {
        const lease = patch[LEASE_KEY];
        if (lease && lease.schema) {
          setCalls += 1;
          if (setCalls === 1) {
            const d = createDeferredMacro(() => { metadata[agentId] = structuredClone(patch); });
            pendingSeq1.push(d);
            return d.promise;
          }
          return new Promise((res) => { setTimeout(() => { metadata[agentId] = structuredClone(patch); res(); }, 15); });
        }
        if (hangNextNull) {
          hangNextNull = false;
          const d = createDeferredMacro(() => { delete metadata[agentId]?.[LEASE_KEY]; });
          pendingGhostNull.push(d);
          return d.promise;
        }
        return new Promise((res) => { setTimeout(() => { delete metadata[agentId]?.[LEASE_KEY]; res(); }, 10); });
      },
      log: () => {}, logError: () => {},
    });
    try {
      const s1 = coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      await flush(40);
      clock.advanceMono(5_000);
      await s1;
      await coord.release("ctrl-a");
      hangNextNull = true;
      await pendingSeq1[0].resolveLater(10);
      await flush(60);
      assert.equal(pendingGhostNull.length, 1, "clearGhost is pending and NOT timed out");

      // 在 pending clear 超时前重新激活写 seq2。
      clock.advanceBoth(1_000);
      await coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 2);
      assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 2);

      // 放行未超时的 pending clear（late===false）→ 物理抹掉 seq2 → 必须立刻标脏并异步重断言恢复 seq2。
      await pendingGhostNull[0].resolveLater(10);
      await delay(80);
      await flush(80);
      const durable = metadata["ctrl-a"]?.[LEASE_KEY];
      assert.ok(durable, "seq2 must be reasserted after normal-resolved pending clear wiped it");
      assert.equal(durable.seq, 2);
      assert.equal(coord.hasActiveLease("ctrl-a"), true);
      assert.equal(readRequirementWakeLeaseValue(durable, "ctrl-a", clock.wall()).active, true);
    } finally {
      coord.dispose();
      await delay(40);
      await flush();
    }
  }

  // Subcase 4: 超时后的旧 seq1 跨 releaseAll + 重新 sync(active) 写 seq2 后迟到 resolve（跨代际 late===true），
  // 必须先识别存在更新权威 active(seq2) 并标脏重断言 seq2，绝不能因旧 op 代际失配而跳过标脏！
  {
    const clock = createSplitClock({ wall: BASE, mono: 10_000 });
    const metadata = {};
    const pendingSeq1 = [];
    let setCalls = 0;
    const coord = createRequirementWakeLeaseCoordinator({
      instanceId: "cho-r6-f04b-late-cross-gen",
      now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono,
      setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      writeTimeoutMs: 5_000, retryDelayMs: 60_000,
      writeMetadata: (agentId, patch) => {
        const lease = patch[LEASE_KEY];
        if (lease && lease.schema) {
          setCalls += 1;
          if (setCalls === 1) {
            const d = createDeferredMacro(() => { metadata[agentId] = structuredClone(patch); });
            pendingSeq1.push(d);
            return d.promise;
          }
          return new Promise((res) => { setTimeout(() => { metadata[agentId] = structuredClone(patch); res(); }, 15); });
        }
        return new Promise((res) => { setTimeout(() => { delete metadata[agentId]?.[LEASE_KEY]; res(); }, 10); });
      },
      log: () => {}, logError: () => {},
    });
    try {
      const s1 = coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      await flush(40);
      clock.advanceMono(5_000);
      await s1;
      await coord.releaseAll();
      await coord.sync([{ agentId: "ctrl-a", status: "active" }]);
      assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 2);
      assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 2);

      // 放行超时旧 seq1（跨 globalGeneration 迟到 resolve）物理覆盖 seq2 → 必须重断言恢复 seq2！
      await pendingSeq1[0].resolveLater(10);
      await delay(80);
      await flush(80);
      const durable = metadata["ctrl-a"]?.[LEASE_KEY];
      assert.ok(durable, "seq2 must survive late cross-generation seq1 overwrite");
      assert.equal(durable.seq, 2, "late cross-gen seq1 must trigger reassert back to seq2");
      assert.equal(coord.hasActiveLease("ctrl-a"), true);
    } finally {
      coord.dispose();
      await delay(40);
      await flush();
    }
  }
});
