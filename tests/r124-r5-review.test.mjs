import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { REQUIREMENT_WAKE_LEASE_METADATA_KEY, readRequirementWakeLeaseValue } from "../shared/requirement-wake.ts";
import { createHostTelemetryPublisher } from "../server/host-telemetry.ts";

/**
 * R124 r5 最终双点封箱独立审查探针：F-01（pending 脏重断言微任务自旋饿死事件循环，含 W-03 单飞）
 * 与 F-02（遥测超时被绕过的旧写迟到 resolve 反盖最新 paused）。
 * 全部使用真实 pending deferred Promise（经宏任务 setTimeout 后才 resolve，绝不用同步 Promise.resolve）。
 * 在未改动父 b2655a43 上先跑出真实红基线，再统一根治转绿。F-01 旧代码自旋用例在隔离子进程中跑超时断言，
 * 避免拖垮主红基线。
 */

const LEASE_KEY = REQUIREMENT_WAKE_LEASE_METADATA_KEY;
const flush = async (rounds = 40) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };

function createSplitClock({ wall = 1_800_000_000_000, mono = 10_000 } = {}) {
  let wallNow = wall;
  let monoNow = mono;
  let nextId = 1;
  const timers = new Map();
  return {
    wall: () => wallNow,
    mono: () => monoNow,
    setTimer: (callback, ms) => { const id = nextId++; timers.set(id, { callback, due: monoNow + Math.max(0, ms) }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    advanceMono: (ms) => {
      const target = monoNow + Math.max(0, ms);
      for (;;) {
        let earliest = null;
        for (const [id, timer] of timers) { if (timer.due <= target && (earliest === null || timer.due < earliest.due)) earliest = { id, ...timer }; }
        if (!earliest) break;
        monoNow = earliest.due; timers.delete(earliest.id); earliest.callback();
      }
      monoNow = target;
    },
  };
}

/**
 * F-01 子进程脚本：untrack/disable 后旧 ghost null 落地将 seq2 标脏，重断言写是真实 pending deferred
 * （宏任务 setTimeout 30ms 后才 resolve）。旧代码 convergencePending 恒 true → kick().finally 微任务自旋
 * 饿死事件循环，子进程内任何宏任务（含重断言 resolve 与下方 250ms 守卫）永不触发 → spawnSync 超时即红。
 * 新代码在途重断言期间 convergencePending=false，事件驱动收敛，宏任务正常 → 绿。
 */
function f01ChildScript(invalidateExpr) {
  const coordUrl = new URL("../server/requirement-wake-lease.ts", import.meta.url).href;
  return [
    `import { createRequirementWakeLeaseCoordinator } from ${JSON.stringify(coordUrl)};`,
    `const LEASE_KEY = ${JSON.stringify(LEASE_KEY)};`,
    "const BASE = 1800000000000;",
    "const flush = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };",
    "let wallNow = BASE, monoNow = 10000, nextId = 1; const timers = new Map();",
    "const clock = { wall: () => wallNow, mono: () => monoNow,",
    "  setTimer: (cb, ms) => { const id = nextId++; timers.set(id, { cb, due: monoNow + Math.max(0, ms) }); return id; },",
    "  clearTimer: (id) => { timers.delete(id); },",
    "  advanceMono: (ms) => { const target = monoNow + Math.max(0, ms); for (;;) { let e = null; for (const [id, t] of timers) { if (t.due <= target && (e === null || t.due < e.due)) e = { id, ...t }; } if (!e) break; monoNow = e.due; timers.delete(e.id); e.cb(); } monoNow = target; } };",
    "const metadata = {}; const pendingSets = []; const pendingNulls = []; let setCalls = 0; let set2Count = 0; let hangGhostNull = false;",
    "const coord = createRequirementWakeLeaseCoordinator({ instanceId: 'cho-r5-f01', now: clock.wall, wallNow: clock.wall, monotonicNow: clock.mono, setTimer: clock.setTimer, clearTimer: clock.clearTimer, writeTimeoutMs: 5000, retryDelayMs: 60000,",
    "  writeMetadata: (agentId, patch) => { const lease = patch[LEASE_KEY];",
    "    if (lease && lease.schema) { setCalls++; if (lease.seq === 2) set2Count++;",
    "      if (setCalls === 1) { return new Promise((res) => { pendingSets.push({ resolve: () => { metadata[agentId] = structuredClone(patch); res(); } }); }); }",
    "      if (setCalls === 3) { return new Promise((res) => { setTimeout(() => { metadata[agentId] = structuredClone(patch); res(); }, 30); }); }",
    "      metadata[agentId] = structuredClone(patch); return Promise.resolve(); }",
    "    if (hangGhostNull) { hangGhostNull = false; return new Promise((res) => { pendingNulls.push({ resolve: () => { delete metadata[agentId]?.[LEASE_KEY]; res(); } }); }); }",
    "    delete metadata[agentId]?.[LEASE_KEY]; return Promise.resolve(); },",
    "  log: () => {}, logError: () => {} });",
    "coord.sync([{ agentId: 'ctrl-a', status: 'active' }]);",
    "await flush();",
    "clock.advanceMono(5000); await flush(60);",
    `await ${invalidateExpr}; await flush(60);`,
    "hangGhostNull = true;",
    "pendingSets[0].resolve(); await flush(80);",
    "coord.sync([{ agentId: 'ctrl-a', status: 'active' }]); await flush(80);",
    "pendingNulls[0].resolve(); await flush(80);",
    "// 重断言此刻为真实 pending deferred（30ms 宏任务）。让宏任务运行；旧代码自旋会饿死这里。",
    "await new Promise((r) => setTimeout(r, 250));",
    "await flush(80);",
    "const durable = metadata['ctrl-a']?.[LEASE_KEY];",
    "console.log(JSON.stringify({ ok: true, seq: durable?.seq ?? null, hasActiveLease: coord.hasActiveLease('ctrl-a'), set2Count, swActive: durable ? readActive(durable) : false }));",
    "function readActive(d) { try { return d.seq === 2; } catch { return false; } }",
    "coord.dispose(); await flush();",
  ].join("\n");
}

function runF01Child(invalidateExpr) {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", f01ChildScript(invalidateExpr)], {
    encoding: "utf8", timeout: 6000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  });
  const stderr = String(child.stderr ?? "");
  const stdout = String(child.stdout ?? "");
  // 旧代码微任务自旋饿死事件循环 → 子进程被超时杀死（signal/非零退出/无结果）。
  assert.equal(child.status, 0, `F-01 must not starve the event loop (pending reassert). child timed out/killed: status=${child.status} signal=${child.signal} stderr=${stderr.slice(0, 300)}`);
  const line = stdout.trim().split("\n").filter(Boolean).pop();
  assert.ok(line, `F-01 child produced no result (event loop starved): stderr=${stderr.slice(0, 300)}`);
  const result = JSON.parse(line);
  assert.equal(result.ok, true);
  assert.equal(result.seq, 2, "convergence rewrites the newest seq2 back to metadata");
  assert.equal(result.hasActiveLease, true, "in-memory gate active after reconvergence");
  assert.equal(result.swActive, true);
  // W-03 单飞：seq2 只被确认写一次 + 重断言一次，绝无在途期间重复多余同 seq 写。
  assert.equal(result.set2Count, 2, `singleflight: exactly one confirm + one reassert of seq2, got ${result.set2Count}`);
}

test("F-01a untrack pending 脏重断言：旧 ghost null 落地标脏 seq2，重断言为真实 pending deferred 时事件循环绝不饿死，放行后 metadataSeq=2/hasActiveLease=true/SW active 且单飞无多余同 seq 写（W-03）", () => {
  runF01Child("coord.release('ctrl-a')");
});

test("F-01b disable/re-enable 同源 pending 脏重断言：releaseAll 后重断言为真实 pending deferred 时事件循环绝不饿死，最终收敛 seq2 且单飞无多余同 seq 写（W-03）", () => {
  runF01Child("coord.releaseAll()");
});

test("F-02 遥测超时被绕过旧写迟到反盖：旧 open 挂起超 writeTimeoutMs=100 → 新 paused 提交 → 放行旧 open 迟到 resolve → 自动补偿重发 paused，最终 committedState===paused 且 lastPublished===paused", async () => {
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
          // 真实 pending deferred：仅当测试显式放行时才物理提交（模拟宿主异步写）。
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
    writeTimeoutMs: 100,
    sampleCpuTimes: cpu,
    sampleMemory: async () => ({ availMemMB: memoryMB, basis: "linux-memavailable", fallback: false }),
    getActivity: () => ({ runningCount: 0 }),
    logError: (line) => logs.push(line),
  };
  const openPublisher = createHostTelemetryPublisher({ ...shared, serverId: "srv-old-gen", getSettings: () => openSettings.value });
  const pausedPublisher = createHostTelemetryPublisher({ ...shared, serverId: "srv-new-gen", getSettings: () => pausedSettings.value });
  try {
    await openPublisher.sampleNow();
    for (let i = 0; i < 4; i++) { feed.busy += 30; feed.idle += 70; wall += 15_000; await openPublisher.sampleNow(); }
    assert.equal(committedState, "open");
    // 旧 open 物理写挂起（真实 pending deferred）。
    hangNext = true;
    memoryMB = 26_000;
    feed.busy += 30; feed.idle += 70; wall += 15_000;
    const oldOpenPromise = openPublisher.sampleNow();
    await flush(40);
    assert.equal(pending.length, 1, "old open physical write hung in-flight");
    assert.equal(pending[0].state, "open");
    // 超过 writeTimeoutMs=100 → 串行链放行。
    clock.advanceMono(100);
    await flush(60);
    // 新代际 paused 立即提交成功。
    const pausedResult = await pausedPublisher.onSettingsChanged();
    assert.equal(pausedResult.published, true);
    assert.equal(pausedResult.signal.state, "paused");
    assert.equal(committedState, "paused");
    assert.equal(pausedPublisher.lastPublished.state, "paused");
    // 放行旧 open 迟到 resolve：物理把最新 paused 覆盖回 open。修复后必须自动补偿重发 paused。
    pending[0].resolve();
    await flush(160);
    assert.equal(committedState, "paused", "late bypassed old open must be compensated: final physical store stays paused, never overwritten back to open");
    assert.equal(pausedPublisher.lastPublished.state, "paused", "authoritative lastPublished stays paused");
    void oldOpenPromise.catch(() => {});
  } finally {
    openPublisher.dispose();
    pausedPublisher.dispose();
    await flush();
    for (const p of pending) p.resolve();
    await flush();
  }
});
