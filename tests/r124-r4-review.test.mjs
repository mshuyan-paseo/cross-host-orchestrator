import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import {
  REQUIREMENT_WAKE_LEASE_METADATA_KEY,
  readRequirementWakeLeaseValue,
} from "../shared/requirement-wake.ts";
import { createRequirementWakeLeaseCoordinator } from "../server/requirement-wake-lease.ts";
import { createHostTelemetryPublisher } from "../server/host-telemetry.ts";

/**
 * R124 r4 止损升级独立审查探针：统一收敛状态机根治迟到写竞态。
 * 覆盖 R3-REGRESSION-01（untrack / disable-re-enable 脑裂）、R3-REGRESSION-02（迟到写递归栈溢出）、
 * 可选 W-03（续租迟到成功误删旧有效租约）与 Z-01（遥测串行链头阻塞）。
 * 全部针对真实生产模块；在未改动父 c3831ae2 上先跑出真实红基线，再统一重设计转绿。
 */

const LEASE_KEY = REQUIREMENT_WAKE_LEASE_METADATA_KEY;
const BASE = 1_800_000_000_000;
const flush = async (rounds = 40) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };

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
    jumpWall: (delta) => { wallNow += delta; },
    pending: () => timers.size,
  };
}

async function settlesWithin(promise, realMs = 150) {
  let timer;
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), realMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * R3-REGRESSION-01 场景工厂：seq1 超时 → 失效清理完成 → 迟到 seq1 触发 ghost {KEY:null} 挂起 →
 * 重新 sync(active) 写 seq2 → 放行旧 ghost null（物理抹掉 seq2）。修复后必须自动检测脑裂并收敛恢复。
 * `invalidate(coord)` 选择 untrack(release) 或 disable(releaseAll) 同源路径。
 */
async function runSplitBrainScenario(invalidate, label) {
  const clock = createSplitClock({ wall: BASE, mono: 10_000 });
  const writes = [];
  const pendingSets = [];
  const pendingNulls = [];
  const metadata = {};
  let setCalls = 0;
  let hangNextNull = false;
  const coord = createRequirementWakeLeaseCoordinator({
    instanceId: `cho-r4-split-${label}`,
    now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    writeTimeoutMs: 5000, retryDelayMs: 60_000,
    writeMetadata: (agentId, patch) => {
      const lease = patch[LEASE_KEY];
      writes.push({ agentId, kind: lease && lease.schema ? `set:${lease.seq}` : "null", at: clock.mono() });
      if (lease && lease.schema) {
        if (++setCalls === 1) {
          // 首笔 seq1 挂起；迟到 resolve 时才物理提交 stale seq1。
          return new Promise((resolvePromise) => {
            pendingSets.push({
              resolve: () => { metadata[agentId] = structuredClone(patch); resolvePromise(); },
            });
          });
        }
        metadata[agentId] = structuredClone(patch);
        return Promise.resolve();
      }
      // null 清理：untrack 的首笔立即完成；迟到 seq1 触发的 ghost null 挂起受控放行。
      if (hangNextNull) {
        hangNextNull = false;
        return new Promise((resolvePromise) => {
          pendingNulls.push({
            resolve: () => { delete metadata[agentId]?.[LEASE_KEY]; resolvePromise(); },
          });
        });
      }
      delete metadata[agentId]?.[LEASE_KEY];
      return Promise.resolve();
    },
    log: () => {}, logError: () => {},
  });
  try {
    const syncPromise = coord.sync([{ agentId: "ctrl-a", status: "active" }]);
    await flush();
    assert.equal(pendingSets.length, 1, "seq1 lease write is hung in-flight");
    clock.advanceMono(5000);
    await flush(60);
    assert.equal(await settlesWithin(syncPromise), true, "seq1 bounded write timeout releases the pass");
    // untrack / disable：清理 null 立即完成。
    await settlesWithin(invalidate(coord), 150);
    await flush(60);
    assert.equal(metadata["ctrl-a"]?.[LEASE_KEY], undefined, "invalidation cleanup completed");
    // 迟到旧 seq1 resolve：物理提交 ghost，并触发一笔挂起的 ghost {KEY:null}。
    hangNextNull = true;
    pendingSets[0].resolve();
    await flush(80);
    assert.equal(pendingNulls.length, 1, "late stale seq1 triggers a ghost {KEY:null} compensation write");
    // 重新 sync(active)：主 worker 写 seq2 并确认 active。
    const resyncPromise = coord.sync([{ agentId: "ctrl-a", status: "active" }]);
    await flush(80);
    assert.equal(await settlesWithin(resyncPromise), true, "re-sync writes seq2");
    assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 2, "seq2 confirmed active before the stale ghost null lands");
    assert.equal(coord.hasActiveLease("ctrl-a"), true);
    assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 2);
    // 放行旧 ghost null：物理把 seq2 抹成 null。修复后必须立即失效 active 并异步重写恢复。
    pendingNulls[0].resolve();
    await flush(160);
    const durable = metadata["ctrl-a"]?.[LEASE_KEY];
    const swActive = durable ? readRequirementWakeLeaseValue(durable, "ctrl-a", clock.wall()).active : false;
    assert.ok(durable, "late stale ghost null must be compensated: durable lease restored, not left null");
    assert.equal(durable.seq, 2, "convergence rewrites the newest seq2 back to metadata");
    assert.equal(swActive, true, "real SW reader sees the restored lease as active");
    assert.equal(coord.hasActiveLease("ctrl-a"), true, "in-memory gate agrees with durable metadata (no split-brain)");
    assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 2);
    assert.equal(coord.hasActiveLease("ctrl-a"), swActive, "CHO gate and SW reader must never disagree");
  } finally {
    coord.dispose();
    await flush();
    for (const p of pendingSets) p.resolve();
    for (const p of pendingNulls) p.resolve();
    await flush();
  }
}

test("R3-REGRESSION-01a untrack 脑裂：seq1 超时→untrack 清理→迟到 seq1 触发挂起 ghost null→重新 sync 写 seq2→放行旧 ghost null 后必须自动检测脑裂并恢复元数据与 SW reader active", async () => {
  await runSplitBrainScenario((coord) => coord.release("ctrl-a"), "untrack");
});

test("R3-REGRESSION-01b disable/re-enable 同源脑裂：releaseAll 后重新 sync(active) 写 seq2，迟到 ghost null 抹掉 seq2 必须自动收敛恢复（绝不内存 active 而元数据 missing）", async () => {
  await runSplitBrainScenario((coord) => coord.releaseAll(), "disable");
});

test("R3-REGRESSION-02 迟到写递归栈溢出：seq1 超时+重试 seq2 挂起+旧 seq1 迟到 resolve+seq2 也超时+后续全部 settle，全程零 RangeError/栈溢出且最终收敛一致", () => {
  // 在隔离子进程中复现连续超时挂起场景：旧代码的 finally 同步自递归会打爆栈（RangeError），
  // 子进程崩溃/报错即为红；新代码事件驱动收敛 O(1) 栈深度，子进程干净收敛即为绿。
  // 隔离确保栈溢出绝不拖垮主测试进程。
  const coordUrl = new URL("../server/requirement-wake-lease.ts", import.meta.url).href;
  const script = [
    `import { createRequirementWakeLeaseCoordinator } from ${JSON.stringify(coordUrl)};`,
    `const LEASE_KEY = ${JSON.stringify(LEASE_KEY)};`,
    "const BASE = 1800000000000;",
    "const flush = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };",
    "let wallNow = BASE, monoNow = 10000, nextId = 1; const timers = new Map();",
    "const clock = { wall: () => wallNow, mono: () => monoNow,",
    "  setTimer: (cb, ms) => { const id = nextId++; timers.set(id, { cb, due: monoNow + Math.max(0, ms) }); return id; },",
    "  clearTimer: (id) => { timers.delete(id); },",
    "  advanceMono: (ms) => { const target = monoNow + Math.max(0, ms); for (;;) { let e = null; for (const [id, t] of timers) { if (t.due <= target && (e === null || t.due < e.due)) e = { id, ...t }; } if (!e) break; monoNow = e.due; timers.delete(e.id); e.cb(); } monoNow = target; } };",
    "const metadata = {}; const pendingSets = [];",
    "const coord = createRequirementWakeLeaseCoordinator({ instanceId: 'cho-r4-recursion-child', now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono, setTimer: clock.setTimer, clearTimer: clock.clearTimer, writeTimeoutMs: 5000, retryDelayMs: 1000,",
    "  writeMetadata: (agentId, patch) => { const lease = patch[LEASE_KEY]; if (lease && lease.schema) { return new Promise((res) => { pendingSets.push({ seq: lease.seq, resolve: () => { metadata[agentId] = structuredClone(patch); res(); } }); }); } delete metadata[agentId]?.[LEASE_KEY]; return Promise.resolve(); },",
    "  log: () => {}, logError: () => {} });",
    "coord.sync([{ agentId: 'ctrl-a', status: 'active' }]);",
    "await flush();",
    "clock.advanceMono(5000); await flush(60);",
    "clock.advanceMono(1000); await flush(80);",
    "pendingSets[0].resolve(); await flush(80);",
    "clock.advanceMono(5000); await flush(120);",
    "for (const p of pendingSets) p.resolve(); await flush(160);",
    "const durable = metadata['ctrl-a']?.[LEASE_KEY];",
    "const record = coord.getLeaseRecord('ctrl-a');",
    "console.log(JSON.stringify({ ok: true, recordSeq: record?.seq ?? null, durableSeq: durable?.seq ?? null, hasActiveLease: coord.hasActiveLease('ctrl-a') }));",
    "coord.dispose(); await flush();",
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", timeout: 20_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  });
  const stderr = String(child.stderr ?? "");
  const stdout = String(child.stdout ?? "");
  const stackOverflow = /Maximum call stack size exceeded|RangeError/.test(stderr) || /Maximum call stack size exceeded|RangeError/.test(stdout);
  assert.equal(stackOverflow, false, `late-write compensation must never overflow the stack (O(1) depth), child stderr: ${stderr.slice(0, 400)}`);
  assert.equal(child.status, 0, `isolated scenario must exit cleanly, status=${child.status} stderr=${stderr.slice(0, 400)}`);
  const line = stdout.trim().split("\n").filter(Boolean).pop();
  const result = JSON.parse(line);
  assert.equal(result.ok, true);
  // 最终收敛一致：内存权威记录与元数据同源（无脑裂）。
  if (result.recordSeq !== null) {
    assert.equal(result.durableSeq, result.recordSeq, "in-memory seq matches durable seq after convergence");
    assert.equal(result.hasActiveLease, true);
  } else {
    assert.equal(result.hasActiveLease, false);
  }
});

test("W-03 续租迟到成功不误删：seq2 续租超时后迟到成功、旧 seq1 仍 active 且代际未变 → 采纳 seq2 为最新 active，绝不发 ghost null 删掉旧有效记录", async () => {
  const clock = createSplitClock({ wall: BASE, mono: 10_000 });
  const writes = [];
  const pendingSets = [];
  const metadata = {};
  let setCalls = 0;
  const coord = createRequirementWakeLeaseCoordinator({
    instanceId: "cho-r4-w03",
    now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    writeTimeoutMs: 5000, retryDelayMs: 60_000,
    writeMetadata: (agentId, patch) => {
      const lease = patch[LEASE_KEY];
      writes.push({ agentId, kind: lease && lease.schema ? `set:${lease.seq}` : "null", at: clock.mono() });
      if (lease && lease.schema) {
        if (++setCalls === 2) {
          // 续租 seq2 挂起；迟到 resolve 时才物理提交。
          return new Promise((resolvePromise) => {
            pendingSets.push({
              resolve: () => { metadata[agentId] = structuredClone(patch); resolvePromise(); },
            });
          });
        }
        metadata[agentId] = structuredClone(patch);
        return Promise.resolve();
      }
      delete metadata[agentId]?.[LEASE_KEY];
      return Promise.resolve();
    },
    log: () => {}, logError: () => {},
  });
  try {
    await coord.sync([{ agentId: "ctrl-a", status: "active" }]);
    assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 1, "seq1 active");
    assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 1);
    // 半 TTL 触发续租 seq2（挂起）。
    clock.advanceBoth(90_000);
    await flush(80);
    assert.equal(pendingSets.length, 1, "renewal seq2 issued and hung");
    // seq2 超时；旧 seq1 仍 active、代际未变。
    clock.advanceMono(5000);
    await flush(80);
    assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 1, "seq1 still the confirmed active record after seq2 timeout");
    // seq2 迟到成功。
    pendingSets[0].resolve();
    await flush(160);
    const nullWrites = writes.filter((w) => w.kind === "null");
    assert.equal(nullWrites.length, 0, "a late newer renewal success must never be treated as a ghost and null out the valid lease");
    assert.equal(coord.getLeaseRecord("ctrl-a")?.seq, 2, "late newer seq2 adopted as the newest active record");
    assert.equal(coord.hasActiveLease("ctrl-a"), true);
    assert.equal(metadata["ctrl-a"]?.[LEASE_KEY]?.seq, 2, "durable metadata holds the adopted newer seq2");
    assert.equal(readRequirementWakeLeaseValue(metadata["ctrl-a"]?.[LEASE_KEY], "ctrl-a", clock.wall()).active, true);
  } finally {
    coord.dispose();
    await flush();
    for (const p of pendingSets) p.resolve();
    await flush();
  }
});

test("Z-01 遥测串行链头阻塞根治：旧 transport.write 永不 settle → 有界写超时释放串行链，最新代际 paused 立即推进不永久头阻塞（并脱敏记日志）", async () => {
  const clock = createSplitClock({ wall: 1_720_000_000_000, mono: 10_000 });
  let wall = clock.wall();
  const feed = { busy: 100, idle: 900 };
  const cpu = () => [{ model: "test", speed: 1000, times: { user: feed.busy, nice: 0, sys: 0, idle: feed.idle, irq: 0 } }];
  let memoryMB = 20_000;
  let hangNext = false;
  let committedState = null;
  const pending = [];
  const logs = [];
  const transport = {
    async read() { return null; },
    write(_api, signal) {
      if (hangNext) {
        hangNext = false;
        return new Promise((resolvePromise) => {
          pending.push({ state: signal.state, resolve: () => { committedState = signal.state; resolvePromise(true); } });
        });
      }
      committedState = signal.state;
      return Promise.resolve(true);
    },
  };
  const openSettings = { value: { hostRole: "interactive", paused: false } };
  const pausedSettings = { value: { hostRole: "interactive", paused: true } };
  const shared = {
    transport,
    now: () => wall,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    writeTimeoutMs: 5000,
    sampleCpuTimes: cpu,
    sampleMemory: async () => ({ availMemMB: memoryMB, basis: "linux-memavailable", fallback: false }),
    getActivity: () => ({ runningCount: 0 }),
    logError: (line) => logs.push(line),
  };
  const openPublisher = createHostTelemetryPublisher({ ...shared, serverId: "srv-old-gen", getSettings: () => openSettings.value });
  const pausedPublisher = createHostTelemetryPublisher({ ...shared, serverId: "srv-new-gen", getSettings: () => pausedSettings.value });
  try {
    // 预热旧发布器到 ready/open（未挂起，立即写）。
    await openPublisher.sampleNow();
    for (let i = 0; i < 4; i++) {
      feed.busy += 30; feed.idle += 70; wall += 15_000;
      await openPublisher.sampleNow();
    }
    assert.equal(committedState, "open");
    // 旧代际 open 物理写永不 settle。
    hangNext = true;
    memoryMB = 26_000;
    feed.busy += 30; feed.idle += 70; wall += 15_000;
    const oldOpenPromise = openPublisher.sampleNow();
    await flush(40);
    assert.equal(pending.length, 1, "old open physical write is hung in-flight");
    assert.equal(pending[0].state, "open");
    // 新代际 paused 排队在旧写之后。
    const pausedPromise = pausedPublisher.onSettingsChanged();
    await flush(60);
    assert.equal(committedState, "open", "paused must not commit while the old physical write is still in flight");
    // 有界写超时到期 → 释放串行链 → 最新代际 paused 立即推进。
    clock.advanceMono(5000);
    await flush(120);
    const pausedSettled = await settlesWithin(pausedPromise, 200);
    assert.equal(pausedSettled, true, "bounded write timeout must release the serial chain so the newest paused publish proceeds (no permanent head-of-line block)");
    const pausedResult = await pausedPromise;
    assert.equal(pausedResult.published, true);
    assert.equal(pausedResult.signal.state, "paused");
    assert.equal(committedState, "paused", "final physical commit is the newest paused, never head-blocked");
    assert.equal(logs.some((line) => /timed out|timeout/i.test(line)), true, "write timeout is logged via sanitized logError");
    assert.equal(logs.some((line) => /token|secret|password|C:\\Users/i.test(line)), false);
    void oldOpenPromise.catch(() => {});
  } finally {
    openPublisher.dispose();
    pausedPublisher.dispose();
    await flush();
    for (const p of pending) p.resolve();
    await flush();
  }
});
