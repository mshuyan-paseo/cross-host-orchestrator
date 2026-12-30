import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

/**
 * R239 — AG tier correction: single global subscription, bounded retry after transient subscribe
 * failure, immutable-sort full pagination, and complete cleanup on dispose.
 *
 * The doubles below model the real @getpaseo/client@0.23.1 local listener bus:
 * - agents.subscribe(handler) and PaseoAgentHandle.subscribe(handler) both only add another callback
 *   to the same agentListeners set (no per-agent filtering in the client).
 * - agents.list({subscribe:{}}) returns the first page snapshot plus an owned subscription whose
 *   release() closes the daemon stream; later pages are requested with page.cursor and no subscribe.
 */

const DISPATCH_LABELS = { "paseo.parent-agent-id": "root-1" };
const flush = async (rounds = 16) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function snap(id, tier, labels = DISPATCH_LABELS, extra = {}) {
  return {
    id,
    provider: "antigravity/gemini-4-neon",
    status: "running",
    labels: { ...labels },
    thinkingOptionId: tier,
    effectiveThinkingOptionId: tier,
    metadata: {},
    ...extra,
  };
}

/** Snapshot whose labels getter counts how many times shouldCorrectAgTier read it. */
function snapWithLabelCounter(id, tier, labels = DISPATCH_LABELS) {
  const agent = snap(id, tier);
  delete agent.labels;
  const counter = { reads: 0 };
  Object.defineProperty(agent, "labels", {
    enumerable: true,
    get() {
      counter.reads += 1;
      return { ...labels };
    },
  });
  return { agent, counter };
}

function cloneOptions(options) {
  return options === undefined ? undefined : JSON.parse(JSON.stringify(options));
}

function pageResult(entries, { hasMore = false, nextCursor = null, subscription = null } = {}) {
  const result = {
    entries: entries.map((agent) => ({ agent })),
    pageInfo: { hasMore, nextCursor },
    requestId: "r239-list",
  };
  if (subscription) result.subscription = subscription;
  return result;
}

/** Local listener bus faithful to @getpaseo/client 0.23.1 (subscribe + ref().subscribe share it). */
function createBusPaseo(onList) {
  const listeners = new Set();
  const metrics = {
    listCalls: [],
    discoveryUnsubscribes: 0,
    refCalls: 0,
    refSubscribeCalls: 0,
    releaseCalls: 0,
    subscriptionsCreated: 0,
  };
  const api = {
    agents: {
      subscribe(handler) {
        listeners.add(handler);
        return () => {
          if (listeners.delete(handler)) metrics.discoveryUnsubscribes += 1;
        };
      },
      async list(options) {
        metrics.listCalls.push(cloneOptions(options));
        return await onList(options, metrics);
      },
      ref(id) {
        metrics.refCalls += 1;
        return {
          subscribe(handler) {
            metrics.refSubscribeCalls += 1;
            listeners.add(handler);
            return () => {
              listeners.delete(handler);
            };
          },
        };
      },
    },
  };
  return {
    api,
    metrics,
    emit(update) {
      const payload = update?.type === "agent_update" ? update.payload : update;
      // Snapshot: adding another listener while dispatching must not receive the current event.
      for (const listener of [...listeners]) listener(payload);
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

/** Deterministic retry scheduler double: records requested delays and lets the test fire them. */
function manualScheduler() {
  const pending = new Map();
  let seq = 0;
  const delays = [];
  return {
    delays,
    schedule(callback, delayMs) {
      delays.push(delayMs);
      const id = (seq += 1);
      pending.set(id, callback);
      return () => {
        pending.delete(id);
      };
    },
    get pendingCount() {
      return pending.size;
    },
    fireNext() {
      const next = pending.entries().next();
      if (next.done) return false;
      pending.delete(next.value[0]);
      next.value[1]();
      return true;
    },
  };
}

function makeCorrector(overrides = {}) {
  const calls = [];
  const logs = [];
  const corrector = createAgTierCorrector({
    setThinkingOption: async (id, tier) => {
      calls.push({ id, tier });
    },
    log: (line) => logs.push(line),
    ...overrides,
  });
  return { corrector, calls, logs };
}

const { createAgTierCorrector } = await import("../server/ag-tier-correction.ts");

test("R239 retry: first subscribe-list rejection leaves no attached lock; later attachPaseo re-enters, rebuilds the single global listener and corrects the dispatched AG session", async () => {
  let failuresLeft = 1;
  const offender = snap("ag-retry", "xhigh");
  const bus = createBusPaseo(async (options, metrics) => {
    if (failuresLeft > 0) {
      failuresLeft -= 1;
      throw new Error("transient daemon unavailable");
    }
    assert.deepEqual(options?.subscribe, {});
    metrics.subscriptionsCreated += 1;
    return pageResult([offender], {
      subscription: {
        release: async () => {
          metrics.releaseCalls += 1;
        },
      },
    });
  });
  const scheduler = manualScheduler();
  const { corrector, calls, logs } = makeCorrector({
    retryBaseMs: 100,
    retryMaxMs: 400,
    scheduleRetry: scheduler.schedule,
  });
  try {
    await corrector.attachPaseo(bus.api);
    assert.equal(bus.metrics.listCalls.length, 1, "first attach attempted the subscribe-list once");
    assert.equal(bus.listenerCount, 0, "failed attach released its local discovery listener");
    assert.equal(bus.metrics.discoveryUnsubscribes, 1);
    assert.equal(bus.metrics.releaseCalls, 0, "rejected subscribe-list produced no owned subscription");
    assert.deepEqual(calls, [], "no correction is possible before the stream is established");
    assert.deepEqual(scheduler.delays, [100], "transient failure schedules one bounded backoff retry");
    assert.equal(scheduler.pendingCount, 1);
    assert.equal(logs.filter((line) => /observation unavailable/.test(line)).length, 1);
    assert.equal(logs.some((line) => line.includes("transient daemon unavailable")), false, "raw host error text is never logged");

    // The next plugin lifecycle attach() must re-enter immediately instead of silently early-returning.
    await corrector.attachPaseo(bus.api);
    await flush();
    assert.equal(bus.metrics.listCalls.length, 2, "manual attach re-issued subscribe-list");
    assert.equal(scheduler.pendingCount, 0, "pending retry timer was cancelled by the explicit attach");
    assert.equal(bus.listenerCount, 1, "exactly one global local listener is active after recovery");
    assert.deepEqual(calls, [{ id: "ag-retry", tier: "high" }]);
    assert.match(logs.at(-1), /corrected dispatched antigravity agent ag-retry: thinking option xhigh -> high/);

    // A later attach while healthy is a true no-op (no duplicate listener or resubscribe).
    await corrector.attachPaseo(bus.api);
    assert.equal(bus.metrics.listCalls.length, 2);
    assert.equal(bus.listenerCount, 1);
  } finally {
    corrector.dispose();
  }
  assert.equal(bus.listenerCount, 0);
  assert.equal(bus.metrics.discoveryUnsubscribes, 2, "first failed attempt + successful attempt each removed their own listener");
  assert.equal(bus.metrics.releaseCalls, 1, "owned list subscription released exactly once");
});

test("R239 retry: repeated transient rejections auto-retry with bounded exponential backoff, recover on success, throttle logs, and stop after dispose", async () => {
  let failuresLeft = 4;
  const offender = snap("ag-auto-retry", "max");
  const bus = createBusPaseo(async (options, metrics) => {
    if (failuresLeft > 0) {
      failuresLeft -= 1;
      throw new Error("transient transport reset secret-body");
    }
    assert.deepEqual(options?.subscribe, {});
    metrics.subscriptionsCreated += 1;
    return pageResult([offender], {
      subscription: {
        release: async () => {
          metrics.releaseCalls += 1;
        },
      },
    });
  });
  const scheduler = manualScheduler();
  const { corrector, calls, logs } = makeCorrector({
    retryBaseMs: 10,
    retryMaxMs: 40,
    scheduleRetry: scheduler.schedule,
  });
  try {
    await corrector.attachPaseo(bus.api);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      assert.equal(bus.metrics.listCalls.length, attempt);
      assert.equal(scheduler.pendingCount, 1, `failure ${attempt} scheduled exactly one retry timer`);
      assert.equal(scheduler.fireNext(), true);
      await flush();
    }
    assert.equal(bus.metrics.listCalls.length, 5, "four failed attempts followed by one successful retry");
    assert.deepEqual(scheduler.delays, [10, 20, 40, 40], "exponential backoff doubles and is capped at retryMaxMs");
    assert.equal(scheduler.pendingCount, 0, "successful attach leaves no retry timer pending");
    assert.deepEqual(calls, [{ id: "ag-auto-retry", tier: "high" }]);
    assert.equal(bus.listenerCount, 1);
    const failureLogs = logs.filter((line) => /observation unavailable/.test(line));
    assert.equal(failureLogs.length, 3, "failure logs are throttled instead of one per retry attempt");
    assert.equal(failureLogs.some((line) => line.includes("secret-body")), false, "raw transient error text is not logged");
    assert.equal(logs.filter((line) => /observation established/.test(line)).length, 1, "recovery is logged once");
    // Success resets the backoff: a later healthy attach is a no-op.
    await corrector.attachPaseo(bus.api);
    assert.equal(bus.metrics.listCalls.length, 5);
  } finally {
    corrector.dispose();
  }
  assert.equal(bus.listenerCount, 0);
  assert.equal(bus.metrics.releaseCalls, 1);
});

test("R239 retry: transient failure on a later baseline page releases the partial subscription/listener and retries the full baseline", async () => {
  let failSecondPage = true;
  const page1 = [snap("ag-page1-safe", "high")];
  const page2 = [snap("ag-page2-after-retry", "xhigh")];
  const bus = createBusPaseo(async (options, metrics) => {
    if (options?.subscribe) {
      metrics.subscriptionsCreated += 1;
      return pageResult(page1, {
        hasMore: true,
        nextCursor: "cursor-2",
        subscription: {
          release: async () => {
            metrics.releaseCalls += 1;
          },
        },
      });
    }
    if (options?.page?.cursor === "cursor-2") {
      if (failSecondPage) {
        failSecondPage = false;
        throw new Error("transient page failure");
      }
      return pageResult(page2);
    }
    throw new Error(`unexpected cursor ${String(options?.page?.cursor)}`);
  });
  const scheduler = manualScheduler();
  const { corrector, calls } = makeCorrector({
    retryBaseMs: 25,
    retryMaxMs: 100,
    scheduleRetry: scheduler.schedule,
  });
  try {
    await corrector.attachPaseo(bus.api);
    await flush();
    assert.equal(bus.metrics.listCalls.length, 2, "first round reached the failing second page");
    assert.equal(bus.metrics.releaseCalls, 1, "partial owned subscription was released on failure");
    assert.equal(bus.listenerCount, 0, "partial global listener was removed on failure");
    assert.deepEqual(calls, [], "second-page offender was not silently abandoned");
    assert.deepEqual(scheduler.delays, [25]);

    assert.equal(scheduler.fireNext(), true);
    await flush();
    assert.equal(bus.metrics.listCalls.length, 4, "retry restarted from the first page and completed the second");
    assert.equal(bus.metrics.releaseCalls, 1, "only the failed attempt's subscription was released so far");
    assert.equal(bus.listenerCount, 1);
    assert.deepEqual(calls, [{ id: "ag-page2-after-retry", tier: "high" }]);
    assert.equal(scheduler.pendingCount, 0);
  } finally {
    corrector.dispose();
  }
  assert.equal(bus.metrics.releaseCalls, 2, "successful retry subscription released exactly once on dispose");
  assert.equal(bus.listenerCount, 0);
});

test("R239 dispose: cancels a pending real retry timer and ignores late subscription resolution, leaving no timers/listeners/subscriptions behind", async () => {
  // (a) Real timer path: fail once, dispose before the bounded timer fires, nothing retries afterwards.
  const failing = createBusPaseo(async () => {
    throw new Error("transient host outage");
  });
  const realTimer = makeCorrector({ retryBaseMs: 15, retryMaxMs: 30 });
  await realTimer.corrector.attachPaseo(failing.api);
  assert.equal(failing.metrics.listCalls.length, 1);
  assert.equal(failing.listenerCount, 0);
  realTimer.corrector.dispose();
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(failing.metrics.listCalls.length, 1, "disposed corrector never fires its pending retry timer");
  assert.equal(failing.listenerCount, 0);
  assert.equal(failing.metrics.releaseCalls, 0);
  assert.deepEqual(realTimer.calls, []);

  // (b) Dispose while subscribe-list is still in flight: release its listener now, release the late
  // owned subscription when it arrives, and never process the late snapshot.
  let resolveList;
  const pendingList = new Promise((resolve) => {
    resolveList = resolve;
  });
  const delayed = createBusPaseo(async (options, metrics) => {
    if (!options?.subscribe) throw new Error("no later page expected");
    metrics.subscriptionsCreated += 1;
    return await pendingList;
  });
  const inFlight = makeCorrector({ retryBaseMs: 10, retryMaxMs: 20 });
  const attaching = inFlight.corrector.attachPaseo(delayed.api);
  await flush(4);
  assert.equal(delayed.metrics.listCalls.length, 1);
  assert.equal(delayed.listenerCount, 1, "listener exists while the first round is in flight");
  inFlight.corrector.dispose();
  assert.equal(delayed.listenerCount, 0, "dispose immediately removes the in-flight discovery listener");
  resolveList(
    pageResult([snap("ag-late-after-dispose", "xhigh")], {
      subscription: {
        release: async () => {
          delayed.metrics.releaseCalls += 1;
        },
      },
    }),
  );
  await attaching;
  await flush();
  assert.equal(delayed.metrics.releaseCalls, 1, "late owned subscription released after dispose");
  assert.equal(delayed.listenerCount, 0);
  assert.deepEqual(inFlight.calls, [], "no correction after dispose");
});

test("R239 pagination: baseline follows nextCursor across pages with immutable created_at asc sort and corrects dispatched AG offenders beyond the first 200 active sessions", async () => {
  const pages = [
    Array.from({ length: 200 }, (_, i) => ({
      id: `other-${i}`,
      provider: "claude/opus",
      status: "running",
      labels: {},
      metadata: {},
    })),
    [
      ...Array.from({ length: 198 }, (_, i) => ({
        id: `other-p2-${i}`,
        provider: "claude/opus",
        status: "running",
        labels: {},
        metadata: {},
      })),
      snap("ag-page-2", "xhigh"),
      snap("manual-ag-page-2", "max", {}),
    ],
    [snap("ag-page-3", "max"), snap("safe-ag-page-3", "high"), ...Array.from({ length: 27 }, (_, i) => ({ id: `other-p3-${i}`, provider: "claude/opus", status: "running", labels: {}, metadata: {} }))],
  ];
  const cursors = [null, "cursor-page-2", "cursor-page-3"];
  const bus = createBusPaseo(async (options, metrics) => {
    if (options?.subscribe) {
      assert.equal(options.page?.cursor, undefined);
      metrics.subscriptionsCreated += 1;
      return pageResult(pages[0], {
        hasMore: true,
        nextCursor: cursors[1],
        subscription: {
          release: async () => {
            metrics.releaseCalls += 1;
          },
        },
      });
    }
    const index = cursors.indexOf(options?.page?.cursor);
    assert.notEqual(index, -1, `unexpected cursor ${String(options?.page?.cursor)}`);
    return pageResult(pages[index], {
      hasMore: index < pages.length - 1,
      nextCursor: index < pages.length - 1 ? cursors[index + 1] : null,
    });
  });
  const { corrector, calls } = makeCorrector();
  try {
    await corrector.attachPaseo(bus.api);
    await flush();
    assert.equal(bus.metrics.listCalls.length, 3, "all three pages were scanned for 430 active sessions");
    for (const [index, options] of bus.metrics.listCalls.entries()) {
      assert.equal(options.includeBackground, true, `page ${index + 1} includes background sessions`);
      assert.deepEqual(
        options.sort,
        [{ key: "created_at", direction: "asc" }],
        `page ${index + 1} pins the immutable created_at ascending sort`,
      );
      assert.equal(options.page?.limit, 200, `page ${index + 1} uses the bounded page size`);
    }
    assert.deepEqual(bus.metrics.listCalls[0].subscribe, {}, "only page 1 establishes the subscription");
    assert.equal(bus.metrics.listCalls[1].subscribe, undefined, "page 2 is a plain cursor query (no second stream)");
    assert.equal(bus.metrics.listCalls[2].subscribe, undefined, "page 3 is a plain cursor query (no third stream)");
    assert.equal(bus.metrics.listCalls[1].page.cursor, "cursor-page-2");
    assert.equal(bus.metrics.listCalls[2].page.cursor, "cursor-page-3");
    assert.equal(bus.metrics.subscriptionsCreated, 1, "pagination never opens more than one stream");
    assert.equal(bus.listenerCount, 1, "exactly one global local listener covers all pages and live updates");
    assert.equal(bus.metrics.refSubscribeCalls, 0, "no per-agent handles are registered");
    assert.deepEqual(
      calls,
      [
        { id: "ag-page-2", tier: "high" },
        { id: "ag-page-3", tier: "high" },
      ],
      "only dispatched AG offenders on pages 2 and 3 are corrected; manual AG and other providers are untouched",
    );
    assert.equal(bus.metrics.releaseCalls, 0);
  } finally {
    corrector.dispose();
  }
  assert.equal(bus.metrics.releaseCalls, 1);
  assert.equal(bus.listenerCount, 0);
});

test("R239 pagination bounds: repeated/circular cursors stop immediately and maxPages caps the baseline scan while the live subscription stays active", async () => {
  // (a) A cursor that never changes must not loop forever.
  const loopingBus = createBusPaseo(async (options, metrics) => {
    if (options?.subscribe) {
      metrics.subscriptionsCreated += 1;
      return pageResult([], {
        hasMore: true,
        nextCursor: "cursor-loop",
        subscription: {
          release: async () => {
            metrics.releaseCalls += 1;
          },
        },
      });
    }
    return pageResult([], { hasMore: true, nextCursor: "cursor-loop" });
  });
  const loop = makeCorrector();
  try {
    await loop.corrector.attachPaseo(loopingBus.api);
    assert.equal(loopingBus.metrics.listCalls.length, 2, "cursor loop detected after the repeated cursor was observed once");
    assert.equal(loopingBus.listenerCount, 1, "live subscription remains active after a bounded baseline");
    assert.equal(loop.logs.some((line) => /baseline scan incomplete/.test(line)), true, "bounded/incomplete baseline is reported, never silent");
    await loop.corrector.attachPaseo(loopingBus.api);
    assert.equal(loopingBus.metrics.listCalls.length, 2, "healthy attached corrector does not rescan on every attach call");
  } finally {
    loop.corrector.dispose();
  }
  assert.equal(loopingBus.metrics.releaseCalls, 1);
  assert.equal(loopingBus.listenerCount, 0);

  // (b) Unique cursors with endless hasMore stop exactly at the configured page cap.
  const endlessBus = createBusPaseo(async (options, metrics) => {
    if (options?.subscribe) {
      metrics.subscriptionsCreated += 1;
      return pageResult([], {
        hasMore: true,
        nextCursor: "cursor-1",
        subscription: {
          release: async () => {
            metrics.releaseCalls += 1;
          },
        },
      });
    }
    const n = Number(String(options?.page?.cursor).split("-")[1]);
    return pageResult([], { hasMore: true, nextCursor: `cursor-${n + 1}` });
  });
  const capped = makeCorrector({ maxPages: 3 });
  try {
    await capped.corrector.attachPaseo(endlessBus.api);
    assert.equal(endlessBus.metrics.listCalls.length, 3, "baseline scan stopped at maxPages=3");
    assert.equal(endlessBus.metrics.listCalls[0].subscribe !== undefined, true);
    assert.equal(endlessBus.metrics.listCalls[1].subscribe, undefined);
    assert.equal(endlessBus.metrics.listCalls[2].subscribe, undefined);
    assert.equal(endlessBus.listenerCount, 1);
    assert.equal(capped.logs.some((line) => /baseline scan incomplete/.test(line)), true);
  } finally {
    capped.corrector.dispose();
  }
  assert.equal(endlessBus.metrics.releaseCalls, 1);
  assert.equal(endlessBus.listenerCount, 0);
});

test("R239 single global subscription: one live agent_update reaches processAgent exactly once even with many observed AG sessions (no N+1 handle callbacks)", async () => {
  const baseline = Array.from({ length: 5 }, (_, i) => snap(`ag-baseline-${i}`, "high"));
  const bus = createBusPaseo(async (options, metrics) => {
    if (!options?.subscribe) throw new Error("unexpected extra page");
    metrics.subscriptionsCreated += 1;
    return pageResult(baseline, {
      subscription: {
        release: async () => {
          metrics.releaseCalls += 1;
        },
      },
    });
  });
  const { corrector, calls, logs } = makeCorrector();
  try {
    await corrector.attachPaseo(bus.api);
    assert.equal(bus.metrics.refSubscribeCalls, 0, "no PaseoAgentHandle.subscribe callbacks are registered");
    assert.equal(bus.metrics.refCalls, 0, "corrector never calls agents.ref(...).subscribe");
    assert.equal(bus.listenerCount, 1, "only the single global agents.subscribe listener is registered for five AG sessions");

    // Count processAgent invocations through the one property read exactly once per invocation in
    // shouldCorrectAgTier: the live snapshot's labels getter.
    const first = snapWithLabelCounter("ag-live-single", "xhigh");
    bus.emit({ type: "agent_update", payload: { kind: "upsert", agent: first.agent } });
    await flush();
    assert.equal(first.counter.reads, 1, "one live upsert invoked processAgent once (old per-handle fan-out invoked it N+1 times)");
    assert.deepEqual(calls, [{ id: "ag-live-single", tier: "high" }]);
    assert.equal(logs.filter((line) => /corrected dispatched antigravity agent ag-live-single/.test(line)).length, 1);
    assert.equal(bus.metrics.refSubscribeCalls, 0);
    assert.equal(bus.listenerCount, 1);

    // Further live events still go through the same single listener; messages for other ids do not
    // multiply callbacks either.
    const second = snapWithLabelCounter("ag-live-safe", "high");
    bus.emit({ type: "agent_update", payload: { kind: "upsert", agent: second.agent } });
    await flush();
    assert.equal(second.counter.reads, 1);
    assert.equal(bus.listenerCount, 1);
    assert.equal(bus.metrics.refSubscribeCalls, 0);
  } finally {
    corrector.dispose();
  }
  assert.equal(bus.listenerCount, 0);
  assert.equal(bus.metrics.releaseCalls, 1);
  assert.equal(bus.metrics.discoveryUnsubscribes, 1);
});

test("R239 R2 M-1: after attach succeeds, tens of thousands of unrelated/non-AG live events retain O(1) memory (baseline liveSeen released)", () => {
  const moduleUrl = new URL("../server/ag-tier-correction.ts", import.meta.url).href;
  const script = `
import { createAgTierCorrector } from ${JSON.stringify(moduleUrl)};
let handler = null;
let releaseCalls = 0;
const api = {
  agents: {
    subscribe(h) {
      handler = h;
      return () => { handler = null; };
    },
    async list() {
      return {
        entries: [],
        pageInfo: { hasMore: false, nextCursor: null },
        subscription: { release: async () => { releaseCalls += 1; } },
      };
    },
  },
};
const corrector = createAgTierCorrector({
  setThinkingOption: async () => { throw new Error("unrelated events must never trigger correction"); },
  log: () => {},
});
await corrector.attachPaseo(api);
if (typeof handler !== "function") throw new Error("global listener was not registered");
if (typeof global.gc !== "function") throw new Error("--expose-gc unavailable");
global.gc();
global.gc();
const before = process.memoryUsage().heapUsed;
const total = 40000;
const padding = "x".repeat(1024);
for (let i = 0; i < total; i += 1) {
  handler({
    kind: "upsert",
    agent: {
      id: "unrelated-" + i + "-" + padding,
      provider: "claude/opus",
      status: "running",
      labels: {},
      thinkingOptionId: "max",
      effectiveThinkingOptionId: "max",
    },
  });
}
global.gc();
global.gc();
const after = process.memoryUsage().heapUsed;
const deltaMiB = (after - before) / (1024 * 1024);
process.stdout.write(JSON.stringify({ deltaMiB, releaseCalls, listenerActive: typeof handler === "function" }) + "\\n");
corrector.dispose();
`;
  const run = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "--eval", script], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(run.status, 0, `memory probe failed: ${run.stderr || run.stdout}`);
  const lines = run.stdout.trim().split(/\r?\n/).filter(Boolean);
  const result = JSON.parse(lines.at(-1));
  assert.equal(result.listenerActive, true, "the steady-state global listener remains active");
  assert.equal(result.releaseCalls, 0, "probe did not dispose before measuring");
  assert.ok(
    result.deltaMiB < 8,
    `after baseline success, 40,000 non-AG live events retained ${result.deltaMiB.toFixed(2)} MiB heap; expected O(1) growth (< 8 MiB) with liveSeen released`,
  );
});

test("R239 R2 S-3: pageLimit above the 0.23.1 protocol wire maximum of 200 is clamped to 200 on every page request", async () => {
  for (const requested of [201, 500, 999]) {
    const bus = createBusPaseo(async (options, metrics) => {
      assert.deepEqual(options?.subscribe, {});
      metrics.subscriptionsCreated += 1;
      return pageResult([], {
        subscription: {
          release: async () => {
            metrics.releaseCalls += 1;
          },
        },
      });
    });
    const { corrector } = makeCorrector({ pageLimit: requested });
    try {
      await corrector.attachPaseo(bus.api);
      assert.equal(bus.metrics.listCalls.length, 1);
      assert.equal(
        bus.metrics.listCalls[0].page.limit,
        200,
        `pageLimit ${requested} must clamp to the protocol maximum 200`,
      );
    } finally {
      corrector.dispose();
    }
  }
});
