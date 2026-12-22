import assert from "node:assert/strict";
import { test } from "node:test";
import { createChildNotifyRecovery } from "../server/child-notify-recovery.ts";
import { DEFAULT_CROSS_HOST_SETTINGS } from "../shared/settings.ts";

const BASE = Date.parse("2026-01-01T00:00:00Z");
const LOCAL = "srv-local";
const REMOTE = "srv-remote";
const PARENT_SERVER_LABEL = "paseo.parent-server-id";
const PARENT_AGENT_LABEL = "paseo.parent-agent-id";

const settle = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * Reproduces the Paseo 0.22.0 send dedup contract (session.js handleSendAgentMessageRequest →
 * messageReceipts.accept / delivery.js enqueueMessage): a persistent receipt Map<messageId, text>.
 * Re-sending the SAME messageId with DIFFERENT text throws `agent_request_key_conflict` (permanent —
 * the daemon keeps the completed receipt). Same id + same text is an idempotent no-op. A fresh
 * messageId always inserts. `record` observes each accepted delivery.
 */
function createDaemonSend() {
  const receipts = new Map();
  const send = async (text, options) => {
    const id = options?.messageId;
    if (id !== undefined) {
      if (receipts.has(id) && receipts.get(id) !== text) {
        throw new Error("agent_request_key_conflict");
      }
      receipts.set(id, text);
    }
  };
  return { send, receipts };
}

function createClock() {
  let current = BASE;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    setTimer: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { callback, at: current + Math.max(0, ms) });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    advance: (ms) => {
      const target = current + ms;
      for (;;) {
        let earliest = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (earliest === null || timer.at < earliest.at)) earliest = { id, ...timer };
        }
        if (!earliest) break;
        current = earliest.at;
        timers.delete(earliest.id);
        earliest.callback();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/** The per-trigger recovery summary line (attach also logs, so do not assume logs[0]). */
const recoveryLog = (h) => h.logs.find((line) => line.includes("[child-notify-recovery] host="));

function hostRow(status, connectedAt) {
  return {
    registrationId: "hst-1",
    serverId: REMOTE,
    label: "win-worker",
    source: { id: "s", key: "k" },
    metadata: {},
    enabled: true,
    status,
    targetDescription: "",
    lastOnlineAt: connectedAt ?? null,
    nextRetryAt: null,
    error: null,
    connectedAt: connectedAt ?? null,
  };
}

function directory(status, connectedAt) {
  return { self: { serverId: LOCAL, label: "cage" }, hosts: [hostRow(status, connectedAt)] };
}

function child(id, opts = {}) {
  return {
    id,
    title: opts.title ?? `child ${id}`,
    status: opts.status ?? "idle",
    updatedAt: opts.updatedAt ?? iso(BASE),
    archivedAt: opts.archivedAt ?? null,
    labels: {
      [PARENT_SERVER_LABEL]: LOCAL,
      [PARENT_AGENT_LABEL]: opts.parent ?? "parent-1",
      ...(opts.extraLabels ?? {}),
    },
  };
}

function timeline(endMs, reply, turnId) {
  return {
    entries: [
      { timestamp: iso(endMs), turnId, item: { type: "assistant_message", text: reply ?? "done" } },
    ],
  };
}

function makeHarness(opts = {}) {
  const clock = createClock();
  const sent = [];
  const logs = [];
  const errors = [];
  const daemon = createDaemonSend();
  // opts.failSendOnce: a Set of parentIds whose FIRST send throws a transient error (then succeeds).
  const failSendOnce = new Set(opts.failSendOnce ?? []);
  // opts.failRefreshOnce: a Set of parentIds whose FIRST refresh throws a transient RPC error
  // (then succeeds) — dispatch 134-A G2-CHO-01 worst-case timing injection.
  const failRefreshOnce = new Set(opts.failRefreshOnce ?? []);
  const refreshCalls = [];
  const dedupStore = { records: opts.initialDedup ?? {} };
  const storage = opts.storage ?? {
    load: async () => ({ ...dedupStore.records }),
    save: async (records) => {
      dedupStore.records = { ...records };
    },
  };
  const settings = {
    ...DEFAULT_CROSS_HOST_SETTINGS,
    childNotifyRecoveryEnabled: opts.enabled ?? true,
    childNotifyRecoveryMergeWindowSeconds: opts.mergeWindowSeconds ?? 5,
    childNotifyRecoveryPollSeconds: opts.pollSeconds ?? 15,
  };

  const children = opts.children ?? [];
  const timelines = opts.timelines ?? {};
  const parents = opts.parents ?? { "parent-1": { id: "parent-1", status: opts.parentStatus ?? "idle", archivedAt: null } };
  const remoteDisposed = { count: 0 };
  const remote = {
    agents: {
      list: async () => {
        if (opts.failList) throw new Error("simulated agents.list failure");
        return { entries: children.map((agent) => ({ agent })), pageInfo: { hasMore: false } };
      },
      ref: (id) => ({ timeline: { refetch: async () => timelines[id] ?? { entries: [] } } }),
    },
    dispose: async () => {
      remoteDisposed.count++;
    },
  };

  let currentDirectory = directory("online", iso(BASE));
  const local = {
    hosts: {
      list: async () => currentDirectory,
      observe: () => ({ ready: new Promise(() => {}), subscribe: () => () => {}, release: async () => {} }),
      client: async () => {
        if (opts.failClient) throw new Error("simulated hosts.client failure");
        return remote;
      },
    },
    agents: {
      ref: (id) => ({
        refresh: async () => {
          refreshCalls.push(id);
          if (failRefreshOnce.has(id)) {
            failRefreshOnce.delete(id);
            throw new Error("simulated transient refresh RPC failure");
          }
          return parents[id] ? { agent: parents[id] } : null;
        },
        send: async (text, options) => {
          if (failSendOnce.has(id)) {
            failSendOnce.delete(id);
            opts.onSendFailure?.(id);
            throw new Error("simulated transient delivery failure");
          }
          await daemon.send(text, options);
          sent.push({ parentId: id, text, options });
        },
      }),
    },
  };

  const recovery = createChildNotifyRecovery({
    getSettings: () => settings,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    storage,
    log: (line) => logs.push(line),
    logError: (line) => errors.push(line),
  });

  const drive = (dir) => {
    currentDirectory = dir;
    recovery.ingestDirectory(dir);
  };

  return { recovery, clock, sent, logs, errors, storage, dedupStore, settings, drive, remoteDisposed, local, children, parents, receipts: daemon.receipts, refreshCalls };
}

async function start(h) {
  h.recovery.attach(h.local);
  await settle();
}

/** Witness an outage: offline at the current clock, then back online; returns the recorded Td. */
function outage(h, { offlineAt, onlineConnectedAt }) {
  h.clock.advance(offlineAt - h.clock.now());
  const td = h.clock.now();
  h.drive(directory("offline", null));
  h.drive(directory("online", onlineConnectedAt ?? iso(td + 1000)));
  return td;
}

async function fireRecovery(h) {
  h.clock.advance(h.settings.childNotifyRecoveryMergeWindowSeconds * 1000);
  await settle();
}

test("flap merge: several offline/online within the window produce one recovery, Td = earliest offline", async () => {
  const h = makeHarness({
    children: [child("c1", { status: "running" })],
  });
  await start(h);
  const firstOffline = BASE + 1000;
  h.clock.advance(1000);
  h.drive(directory("offline", null)); // Td candidate = BASE+1000
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000))); // arm timer
  h.clock.advance(1000);
  h.drive(directory("offline", null)); // flap again, cancel timer, keep earliest Td
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 4000))); // re-arm
  await fireRecovery(h);
  assert.equal(h.sent.length, 1, "merged flaps deliver exactly one message");
  assert.match(h.sent[0].text, /c1/);
  assert.match(h.sent[0].text, /unsubscribe_agent \+ subscribe_agent/);
  // Td is the earliest offline observation (BASE+1000), not the later flap.
  assert.match(recoveryLog(h), new RegExp(iso(firstOffline).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("Td fallback: reconnect without a witnessed offline frame uses the previous connectedAt", async () => {
  const previousConnectedAt = iso(BASE);
  const h = makeHarness({ children: [child("c1", { status: "running" })] });
  await start(h); // seeds seenOnline + lastConnectedAt = BASE
  // Jump straight to a new connectedAt without an offline frame.
  h.drive(directory("online", iso(BASE + 60_000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  assert.match(recoveryLog(h), new RegExp(previousConnectedAt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("disable then enable (row stays, status=disabled) triggers recovery", async () => {
  const h = makeHarness({ children: [child("c1", { status: "running" })] });
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("disabled", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  assert.ok(h.logs.some((l) => l.includes("transition") && l.includes("→disabled")), "logs online→disabled transition");
  assert.ok(h.logs.some((l) => l.includes("transition") && l.includes("→online")), "logs disabled→online transition");
});

test("host disappears then reappears is treated as an outage (Td = disappearance)", async () => {
  const h = makeHarness({ children: [child("c1", { status: "running" })] });
  await start(h);
  h.clock.advance(1000);
  const disappearAt = h.clock.now();
  h.drive({ self: { serverId: LOCAL, label: "cage" }, hosts: [] });
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  assert.ok(h.logs.some((l) => l.includes("→absent")), "logs disappearance as an outage");
  assert.match(recoveryLog(h), new RegExp(iso(disappearAt).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "Td is the disappearance time");
});

test("continued online polls during the merge window must not perpetually reset the timer", async () => {
  const h = makeHarness({ children: [child("c1", { status: "running" })], mergeWindowSeconds: 30, pollSeconds: 10 });
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  // Simulate the poll delivering online every 10s across the 30s window (as on a real host).
  for (let i = 0; i < 4; i++) {
    h.clock.advance(10_000);
    h.drive(directory("online", iso(BASE + 2000)));
    await settle();
  }
  assert.equal(h.sent.length, 1, "recovery fires once despite repeated online polls");
});

test("all non-online states (offline/connecting/error/disabled) form an outage→recovery", async () => {
  for (const status of ["offline", "connecting", "error", "disabled"]) {
    const h = makeHarness({ children: [child("c1", { status: "running" })] });
    await start(h);
    h.clock.advance(1000);
    h.drive(directory(status, null));
    h.clock.advance(1000);
    h.drive(directory("online", iso(BASE + 2000)));
    await fireRecovery(h);
    assert.equal(h.sent.length, 1, `status=${status}`);
    h.recovery.dispose();
  }
});

test("recovery/list failure is logged to stderr and retried, not silently dropped", async () => {
  const h = makeHarness({ children: [child("c1", { status: "running" })], failList: true, mergeWindowSeconds: 5 });
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h); // first attempt fails (list throws)
  assert.equal(h.sent.length, 0);
  assert.ok(h.errors.some((l) => l.includes("recovery failed") && l.includes("simulated agents.list failure")), "failure logged to stderr");
  // A bounded backoff retry is armed; the episode is not dropped.
  assert.ok(h.clock.pending() > 0, "a retry is scheduled");
  h.recovery.dispose();
});

test("hosts.client failure is logged to stderr", async () => {
  const h = makeHarness({ children: [child("c1", { status: "running" })], failClient: true });
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h);
  assert.ok(h.errors.some((l) => l.includes("recovery failed") && l.includes("simulated hosts.client failure")));
  h.recovery.dispose();
});

test("startup catch-up suppressed: a host already offline at attach does not trigger on first online", async () => {
  const h = makeHarness({ children: [child("c1", { status: "running" })] });
  // Initial directory is offline; attach seeds it with seenOnline=false.
  h.drive(directory("offline", null));
  h.recovery.attach(h.local);
  await settle();
  h.drive(directory("online", iso(BASE + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 0, "no startup catch-up");
});

test("classification boundaries: exactly at Td is A; latest of several later turns is A; idle before Td is D", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("at-td", { status: "idle", updatedAt: iso(td) }),
      child("multi-turn", { status: "idle", updatedAt: iso(td + 50_000) }),
      child("before-td", { status: "idle", updatedAt: iso(td - 5000) }),
      child("running", { status: "running", updatedAt: iso(td + 1000) }),
      child("archived", { status: "idle", archivedAt: iso(td + 1000), updatedAt: iso(td + 1000) }),
    ],
    timelines: {
      "at-td": timeline(td, "finished right at Td", "turn-at"),
      "multi-turn": timeline(td + 50_000, "latest of several turns", "turn-late"),
    },
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  const text = h.sent[0].text;
  assert.match(text, /at-td/);
  assert.match(text, /finished right at Td/);
  assert.match(text, /multi-turn/);
  assert.match(text, /latest of several turns/);
  // Dispatch 76-A (R23): the D-class child (idle before Td) is log-only — it must never ride
  // along in the recovery message (old contract asserted its presence; zero outage activity
  // cannot lose a completion notice, so waking the parent about it is a false alarm).
  assert.doesNotMatch(text, /before-td/, "D-class entry is never included in the message");
  assert.match(text, /running/);
  assert.match(text, /archived/);
  // A group carries the completion excerpt; B rebuild; C unsubscribe; D is log-only.
  assert.match(text, /A 断线期间\/之后已完成/);
  assert.match(text, /B 仍在运行/);
  assert.match(text, /C 已归档/);
  assert.doesNotMatch(text, /D 断线前已空闲/, "no D section in any recovery message");
  assert.match(recoveryLog(h), /A=2 B=1 C=1 D=1 parentsNotified=1/, "D stays in the log counters");
});

test("idle with updatedAt >= Td but last turn ended before Td is D, not A", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [child("stale-updated", { status: "idle", updatedAt: iso(td + 1000) })],
    timelines: { "stale-updated": timeline(td - 5000, "old turn", "turn-old") },
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  // Dispatch 76-A (R23): pure D never delivers (old contract asserted one D message).
  assert.equal(h.sent.length, 0, "pure D does not wake the parent");
  assert.ok(h.logs.some((l) => l.includes("reason=pure-D")), "the skip is logged");
  assert.match(recoveryLog(h), /A=0 B=0 C=0 D=1 parentsNotified=0/);
});

test("C category is filtered by Td: earlier archives ignored, at/after Td kept", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("arch-before", { status: "idle", archivedAt: iso(td - 1000), updatedAt: iso(td - 1000) }),
      child("arch-at", { status: "idle", archivedAt: iso(td), updatedAt: iso(td) }),
      child("arch-after", { status: "idle", archivedAt: iso(td + 2000), updatedAt: iso(td + 2000) }),
    ],
    // Dispatch 76-A (R23): a C-only batch now only reminds an active/waiting parent. This test's
    // subject is the Td filter, so the parent is given waitingOn=1 to stay deliverable under the
    // new contract (the old default idle parent with no wait would now be skipped).
    parents: { "parent-1": { id: "parent-1", status: "idle", waitingOn: 1, archivedAt: null } },
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  const text = h.sent[0].text;
  assert.doesNotMatch(text, /arch-before/, "archive earlier than Td is ignored");
  assert.match(text, /arch-at/);
  assert.match(text, /arch-after/);
  assert.match(recoveryLog(h), /A=0 B=0 C=2 D=0/);
});

test("no delivery when every child is ignored (all archived before Td)", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("arch-old-1", { status: "idle", archivedAt: iso(td - 5000), updatedAt: iso(td - 5000) }),
      child("arch-old-2", { status: "idle", archivedAt: iso(td - 1000), updatedAt: iso(td - 1000) }),
    ],
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 0, "all-ignored group does not wake the parent");
});

test("parent not on this host or archived is skipped", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("c-gone", { parent: "parent-gone", status: "running" }),
      child("c-archived-parent", { parent: "parent-archived", status: "running" }),
      child("c-ok", { parent: "parent-1", status: "running" }),
    ],
    parents: {
      "parent-1": { id: "parent-1", status: "idle", archivedAt: null },
      "parent-archived": { id: "parent-archived", status: "idle", archivedAt: iso(BASE) },
      // parent-gone intentionally absent -> refresh returns null
    },
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].parentId, "parent-1");
  assert.match(h.sent[0].text, /c-ok/);
  assert.doesNotMatch(h.sent[0].text, /c-gone/);
  assert.doesNotMatch(h.sent[0].text, /c-archived-parent/);
});

test("dedup persistence: a fresh completion delivery persists its turn record", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [child("c1", { status: "idle", updatedAt: iso(td + 1000) })],
    timelines: { c1: timeline(td + 1000, "the result", "turn-1") },
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  assert.ok(h.dedupStore.records["c1@turn-1"], "dedup record persisted to storage");
});

test("dedup persistence: an already-delivered completion is not re-delivered", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    initialDedup: { "c1@turn-1": BASE },
    children: [child("c1", { status: "idle", updatedAt: iso(td + 1000) })],
    timelines: { c1: timeline(td + 1000, "the result", "turn-1") },
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 0, "the same turn's completion is re-delivered at most once");
});

test("delivery: idle parent is woken and running parent is queued, without impersonating a child", async () => {
  for (const parentStatus of ["idle", "running"]) {
    const td = BASE + 10_000;
    const h = makeHarness({
      parentStatus,
      children: [child("c1", { status: "idle", updatedAt: iso(td + 1000) })],
      timelines: { c1: timeline(td + 1000, "result", "turn-1") },
    });
    await start(h);
    h.clock.advance(td - h.clock.now());
    h.drive(directory("offline", null));
    h.drive(directory("online", iso(td + 1000)));
    await fireRecovery(h);
    assert.equal(h.sent.length, 1, `parent ${parentStatus}`);
    assert.equal(h.sent[0].options.activeTurnBehavior, "queue");
    // No forged child provenance; the plugin-owned messageId prefix is the marker instead.
    assert.equal(h.sent[0].options.sourceAgentId, undefined);
    assert.equal(h.sent[0].options.sourceAgentServerId, undefined);
    assert.match(h.sent[0].options.messageId, /^chnotify-recovery:parent-1:/);
    assert.match(h.sent[0].text, /\[cross-host-orchestrator\] 中继恢复补发/);
    assert.match(h.sent[0].text, /可忽略对应条目/);
  }
});

test("switch off: no detection, no recovery, no delivery", async () => {
  const h = makeHarness({ enabled: false, children: [child("c1", { status: "running" })] });
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 0);
  // attach still logs once (watcher armed), but no recovery trigger/delivery happens when disabled.
  assert.equal(recoveryLog(h), undefined);
});

test("attach logs once with the remote host count and is idempotent", async () => {
  const h = makeHarness({ children: [] });
  await start(h); // first attach
  const attachedLogs = h.logs.filter((line) => line.includes("[child-notify-recovery] attached"));
  assert.equal(attachedLogs.length, 1);
  assert.match(attachedLogs[0], /attached; watching 1 hosts/);
  // Re-attach (as later hooks do) must not start a second watcher or log again.
  h.recovery.attach(h.local);
  await settle();
  assert.equal(h.logs.filter((line) => line.includes("[child-notify-recovery] attached")).length, 1);
  h.recovery.dispose();
});

test("attach without a connected-hosts surface is a silent no-op", async () => {
  const h = makeHarness({ children: [] });
  h.recovery.attach({}); // no hosts.list
  await settle();
  assert.equal(h.logs.length, 0);
  h.recovery.dispose();
});

test("one message per parent aggregates multiple children", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("c1", { parent: "parent-1", status: "running" }),
      child("c2", { parent: "parent-1", status: "idle", updatedAt: iso(td + 1000) }),
      child("c3", { parent: "parent-2", status: "running" }),
    ],
    timelines: { c2: timeline(td + 1000, "result 2", "turn-2") },
    parents: {
      "parent-1": { id: "parent-1", status: "idle", archivedAt: null },
      "parent-2": { id: "parent-2", status: "idle", archivedAt: null },
    },
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 2);
  const p1 = h.sent.find((s) => s.parentId === "parent-1");
  assert.match(p1.text, /c1/);
  assert.match(p1.text, /c2/);
  assert.doesNotMatch(p1.text, /c3/);
});

// ---- Dispatch 44 finding 1: error/closed children must not be labeled "still running" ----

test("finding 1: error child with activity at/after Td is re-delivered as A with error wording and excerpt", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [child("c-err", { status: "error", updatedAt: iso(td + 1000) })],
    timelines: { "c-err": timeline(td + 1000, "last words before the failure", "turn-err") },
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  const text = h.sent[0].text;
  assert.match(text, /A 断线期间\/之后已完成/, "error redelivery rides the A group");
  assert.match(text, /子会话已报错结束/, "wording says the child ended in error");
  assert.match(text, /last words before the failure/, "last reply excerpt is attached");
  assert.doesNotMatch(text, /B 仍在运行/, "an errored child is never 'still running'");
  assert.match(recoveryLog(h), /A=1 B=0/);
  h.recovery.dispose();
});

test("finding 1: error child whose failure pre-dates Td is D, not B", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [child("c-err-old", { status: "error", updatedAt: iso(td - 5000) })],
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  // Dispatch 76-A (R23): an error whose failure pre-dates Td is still classified D (never B),
  // but D is now log-only — the old contract asserted one D message here.
  assert.equal(h.sent.length, 0, "pre-Td error is D and D never wakes the parent");
  assert.match(recoveryLog(h), /A=0 B=0 C=0 D=1 parentsNotified=0/);
  h.recovery.dispose();
});

test("finding 1: error child with unreadable timeline still redelivers via updatedAt proxy", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [child("c-err-noread", { status: "error", updatedAt: iso(td + 1000) })],
  });
  // Make the timeline read throw for this child.
  const originalClient = h.local.hosts.client;
  h.local.hosts.client = async (serverId) => {
    const remote = await originalClient(serverId);
    remote.agents.ref = (id) => ({
      timeline: { refetch: async () => { throw new Error("timeline unreadable"); } },
    });
    return remote;
  };
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /子会话已报错结束/);
  assert.match(recoveryLog(h), /A=1 B=0/);
  h.recovery.dispose();
});

// ---- Dispatch 44 rework (v0.6.4): closed is NOT terminal (resumable). Daemon restart rewrites only
// running/initializing to closed; idle/error keep lastStatus in the list projection (dispatch 47
// R1-2). closed rides the same Td/timeline path as idle/error, so the result is re-delivered either way. ----

test("rework v0.6.4: closed child with a turn ended after Td is redelivered as A with closed marker and excerpt", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [child("c-closed", { status: "closed", updatedAt: iso(td + 1000) })],
    timelines: { "c-closed": timeline(td + 1000, "result before the host restart", "turn-closed") },
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1, "the closed child's last-turn result IS re-delivered");
  const text = h.sent[0].text;
  assert.match(text, /A 断线期间\/之后已完成/, "closed redelivery rides the A group");
  assert.match(text, /c-closed/);
  assert.match(text, /状态=closed（子会话已关闭）/, "closed marker on the entry");
  assert.match(text, /子会话已关闭（可能因宿主重启或 provider 重载）/, "explains why it is closed");
  assert.match(text, /以下是它最后一轮的结果/, "points at the last-turn result");
  assert.match(text, /如果这一轮是被中断的、任务没有完成/, "interrupted-turn guidance");
  assert.match(text, /send_agent_prompt 续派恢复（约 1 分钟后恢复运行）/, "resume guidance");
  assert.match(text, /result before the host restart/, "last reply excerpt attached");
  assert.match(text, /unsubscribe_agent \+ subscribe_agent 重建订阅/, "rebuild the subscription, not cleanup-only");
  assert.doesNotMatch(text, /不会再产生完成通知/, "obsolete terminal wording must be gone");
  assert.doesNotMatch(text, /E 已关闭/, "E category removed");
  assert.doesNotMatch(text, /B 仍在运行/);
  assert.match(recoveryLog(h), /A=1 B=0 C=0 D=0/);
  h.recovery.dispose();
});

test("rework v0.6.4: closed child with updatedAt before Td is D, same handling as idle", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [child("c-closed-old", { status: "closed", updatedAt: iso(td - 5000) })],
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  // Dispatch 76-A (R23): closed-before-Td is still D (same handling as idle), but D is now
  // log-only with no rebuild guidance — the old contract asserted one D message here.
  assert.equal(h.sent.length, 0, "pre-Td closed child is D and D never wakes the parent");
  assert.ok(h.logs.some((l) => l.includes("reason=pure-D")), "the skip is logged");
  assert.match(recoveryLog(h), /A=0 B=0 C=0 D=1 parentsNotified=0/);
  h.recovery.dispose();
});

test("rework v0.6.4: closed child with unreadable timeline and updatedAt >= Td is A with closed marker", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [child("c-closed-noread", { status: "closed", updatedAt: iso(td + 1000) })],
  });
  const remote = await h.local.hosts.client("srv-remote");
  remote.agents.ref = () => ({
    timeline: { refetch: async () => { throw new Error("timeline unreadable after restart"); } },
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  const text = h.sent[0].text;
  assert.match(text, /A 断线期间\/之后已完成/);
  assert.match(text, /状态=closed（子会话已关闭）/);
  assert.match(text, /send_agent_prompt 续派恢复/, "resume guidance present even without an excerpt");
  assert.doesNotMatch(text, /不会再产生完成通知/);
  assert.match(recoveryLog(h), /A=1 B=0 C=0 D=0/);
  h.recovery.dispose();
});

test("rework v0.6.4: no recovery message ever claims a child will never notify again", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("c-closed", { status: "closed", updatedAt: iso(td + 1000) }),
      child("c-err", { status: "error", updatedAt: iso(td + 1000) }),
      child("c-run", { status: "running", updatedAt: iso(td + 1000) }),
      child("c-arch", { status: "idle", archivedAt: iso(td + 1000), updatedAt: iso(td + 1000) }),
      child("c-idle-old", { status: "idle", updatedAt: iso(td - 5000) }),
    ],
    timelines: {
      "c-closed": timeline(td + 1000, "closed result", "turn-closed"),
      "c-err": timeline(td + 1000, "error last words", "turn-err"),
    },
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  const text = h.sent[0].text;
  assert.doesNotMatch(text, /不会再产生完成通知/, "obsolete terminal wording must never appear");
  assert.doesNotMatch(text, /无需重建后等待/, "obsolete cleanup-only wording must never appear");
  assert.doesNotMatch(text, /E 已关闭/, "E category removed");
  h.recovery.dispose();
});

test("finding 1: running and initializing remain B", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("c-run", { status: "running", updatedAt: iso(td + 1000) }),
      child("c-init", { status: "initializing", updatedAt: iso(td + 1000) }),
    ],
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /B 仍在运行/);
  assert.match(recoveryLog(h), /B=2/);
  h.recovery.dispose();
});

// ---- Dispatch 44 finding 2: lock contention must not consume attempts; total budget ----

test("finding 2: a slow first recovery never starves the second host's episode (contention is not failure)", async () => {
  const clock = createClock();
  const sent = [];
  const logs = [];
  const errors = [];
  const daemon = createDaemonSend();
  const settings = {
    ...DEFAULT_CROSS_HOST_SETTINGS,
    childNotifyRecoveryEnabled: true,
    childNotifyRecoveryMergeWindowSeconds: 5,
    childNotifyRecoveryPollSeconds: 15,
  };
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let slowListCalls = 0;
  const remoteFor = (children, slow) => ({
    agents: {
      list: async () => {
        if (slow) { slowListCalls++; await gate; }
        return { entries: children.map((agent) => ({ agent })), pageInfo: { hasMore: false } };
      },
      ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }),
    },
    dispose: async () => {},
  });
  const remotes = {
    "srv-slow": remoteFor([child("slow-c1", { status: "running" })], true),
    "srv-fast": remoteFor([child("fast-c2", { status: "running" })], false),
  };
  const dirTwo = (status) => ({
    self: { serverId: LOCAL, label: "cage" },
    hosts: [
      { ...hostRow(status, iso(BASE)), serverId: "srv-slow", label: "slow" },
      { ...hostRow(status, iso(BASE)), serverId: "srv-fast", label: "fast" },
    ],
  });
  const local = {
    hosts: {
      list: async () => dirTwo("online"),
      observe: () => ({ ready: new Promise(() => {}), subscribe: () => () => {}, release: async () => {} }),
      client: async (serverId) => remotes[serverId],
    },
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { id, status: "idle", archivedAt: null } }),
        send: async (text, options) => { await daemon.send(text, options); sent.push({ parentId: id, text, options }); },
      }),
    },
  };
  const recovery = createChildNotifyRecovery({
    getSettings: () => settings,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    storage: { load: async () => ({}), save: async () => {} },
    log: (line) => logs.push(line),
    logError: (line) => errors.push(line),
  });
  recovery.attach(local);
  await settle();
  clock.advance(1000);
  recovery.ingestDirectory(dirTwo("offline"));
  clock.advance(1000);
  recovery.ingestDirectory(dirTwo("online"));
  // Merge window fires both; srv-slow (inserted first) grabs the global lock and blocks on the gate.
  clock.advance(5000);
  await settle();
  assert.equal(slowListCalls, 1, "slow host recovery is in flight");
  assert.equal(sent.length, 0);
  // The fast host retries while the lock is held: 6 rounds exceed the 4-attempt cap.
  for (let i = 0; i < 6; i++) {
    clock.advance(15_000);
    await settle();
  }
  assert.equal(sent.length, 0, "fast host still waiting for the lock");
  assert.ok(!errors.some((l) => l.includes("giving up")), "contention must not consume attempts or give up");
  releaseGate();
  await settle();
  assert.equal(sent.length, 1, "slow host delivered after its long recovery");
  assert.match(sent[0].text, /slow-c1/);
  clock.advance(15_000);
  await settle();
  assert.equal(sent.length, 2, "fast host delivered once the lock freed");
  assert.match(sent[1].text, /fast-c2/);
  recovery.dispose();
});

test("finding 2: a recovery exceeding the 120s budget fails once, logs, and retries to success", async () => {
  const h = makeHarness({ children: [child("c1", { status: "running" })], mergeWindowSeconds: 5 });
  let listCalls = 0;
  // The harness returns the SAME remote object for every client() call: wrap its list exactly once.
  const remote = await h.local.hosts.client("srv-remote");
  const originalList = remote.agents.list;
  remote.agents.list = async (args) => {
    listCalls++;
    // First call simulates a 130s RPC by advancing the injected clock past the 120s budget.
    if (listCalls === 1) h.clock.advance(130_000);
    return originalList(args);
  };
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 0, "over-budget attempt delivers nothing");
  assert.ok(h.errors.some((l) => l.includes("budget")), "budget exceedance is logged");
  assert.ok(h.clock.pending() > 0, "a backoff retry is scheduled");
  h.clock.advance(15_000);
  await settle();
  assert.equal(h.sent.length, 1, "the retry succeeds within budget");
  assert.equal(listCalls, 2);
  h.recovery.dispose();
});

// ---- Dispatch 44 finding 7: dedup storage failures must not be silent ----

test("finding 7: dedup storage load failure logs one sanitized line; recovery still delivers", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [child("c1", { status: "idle", updatedAt: iso(td + 1000) })],
    timelines: { c1: timeline(td + 1000, "the result", "turn-1") },
    storage: {
      load: async () => { throw new Error("disk read failed"); },
      save: async () => {},
    },
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1, "recovery works with an empty dedup set");
  const loadErrors = h.errors.filter((l) => l.includes("dedup") && l.includes("load"));
  assert.equal(loadErrors.length, 1, "first load failure logged exactly once");
  assert.match(loadErrors[0], /disk read failed/);
  assert.ok(!loadErrors[0].includes("disk read failed".repeat(2)), "sanitized single message");
  h.recovery.dispose();
});

test("finding 7: dedup storage save failure logs once per failure streak, not per episode", async () => {
  const td = BASE + 10_000;
  let failSave = true;
  // Dispatch 76-A (R23): the later episodes have a later Td, so the original idle children fell
  // to D there and only stayed deliverable under the OLD "pure D must deliver" contract. The
  // subject here is the save-failure log streak, so the stimulus is now B-class (running) children,
  // which remain deliverable in every episode under the new contract; all log assertions unchanged.
  const h = makeHarness({
    children: [
      child("c1", { status: "running", updatedAt: iso(td + 1000) }),
      child("c2", { status: "running", updatedAt: iso(td + 1000) }),
      child("c3", { status: "running", updatedAt: iso(td + 1000) }),
    ],
    storage: {
      load: async () => ({}),
      save: async () => { if (failSave) throw new Error("disk write failed"); },
    },
  });
  await start(h);
  const episode = async (connectedAt) => {
    h.clock.advance(20_000);
    h.drive(directory("offline", null));
    h.drive(directory("online", iso(connectedAt)));
    await fireRecovery(h);
  };
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h); // episode 1: save fails -> line 1
  assert.equal(h.sent.length, 1);
  failSave = false;
  await episode(td + 21_000); // episode 2: save succeeds -> streak reset
  assert.equal(h.sent.length, 2);
  failSave = true;
  await episode(td + 41_000); // episode 3: save fails again -> line 2
  assert.equal(h.sent.length, 3);
  const saveErrors = h.errors.filter((l) => l.includes("dedup") && l.includes("save"));
  assert.equal(saveErrors.length, 2, "one line per failure streak, not per episode");
  assert.match(saveErrors[0], /disk write failed/);
  h.recovery.dispose();
});

// ---- Dispatch 47 §1: an in-flight recovery must never swallow a newer episode (episodeSeq) ----

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("dispatch 47: an ok result from an in-flight recovery must not clear a newer episode scheduled during it", async () => {
  const h = makeHarness({
    children: [child("c1", { status: "running" })],
    timelines: { c2: timeline(BASE + 7_500, "second outage result", "turn-2") },
    mergeWindowSeconds: 5,
  });
  const remote = await h.local.hosts.client(REMOTE);
  let listCalls = 0;
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const originalList = remote.agents.list;
  remote.agents.list = async (args) => {
    listCalls++;
    if (listCalls === 1) {
      await gate;
      // Snapshot of the FIRST outage: c2 does not exist yet.
      return { entries: [{ agent: child("c1", { status: "running" }) }], pageInfo: { hasMore: false } };
    }
    return originalList(args);
  };
  await start(h);
  h.clock.advance(1000);
  const td1 = h.clock.now();
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h); // merge window fires; recovery #1 blocks on the gate
  assert.equal(listCalls, 1, "recovery #1 is in flight");
  assert.equal(h.sent.length, 0);
  // Same host drops offline again and reconnects WHILE recovery #1 is in flight.
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.children.push(child("c2", { status: "idle", updatedAt: iso(BASE + 7_500) }));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 4000))); // re-arms the merge window for episode 2
  releaseGate();
  await settle(); // recovery #1 returns ok — its result belongs to the OLD episode
  assert.equal(h.sent.length, 1, "recovery #1 delivered its own old-episode snapshot");
  await fireRecovery(h); // episode 2's window must still fire
  assert.equal(h.sent.length, 2, "the newer episode is not swallowed by the stale ok");
  assert.match(h.sent[1].text, /c2/);
  assert.match(h.sent[1].text, /second outage result/);
  const summaries = h.logs.filter((l) => l.includes("[child-notify-recovery] host="));
  assert.equal(summaries.length, 2, "both episodes ran a recovery");
  assert.match(summaries[1], new RegExp(escapeRe(iso(td1))), "episode 2 keeps the earliest Td");
  h.recovery.dispose();
});

test("dispatch 47: an ok result arriving while the host is still offline keeps pendingTd for the reconnect", async () => {
  const h = makeHarness({ children: [], mergeWindowSeconds: 5 });
  const remote = await h.local.hosts.client(REMOTE);
  let listCalls = 0;
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const originalList = remote.agents.list;
  remote.agents.list = async (args) => {
    listCalls++;
    if (listCalls === 1) {
      await gate;
      return { entries: [], pageInfo: { hasMore: false } }; // first outage saw no children
    }
    return originalList(args);
  };
  await start(h);
  h.clock.advance(1000);
  const td1 = h.clock.now();
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h); // recovery #1 in flight (empty snapshot)
  assert.equal(h.sent.length, 0);
  // Host drops offline again and STAYS offline while recovery #1 finishes.
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.children.push(child("c1", { status: "running" }));
  releaseGate();
  await settle(); // recovery #1 ok — must NOT clear pendingTd
  assert.equal(h.sent.length, 0);
  // Reconnect with the SAME connectedAt: the connectedAt fallback cannot arm anything;
  // only the preserved pendingTd can trigger the second recovery.
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1, "the preserved episode recovers after reconnect");
  assert.match(h.sent[0].text, /c1/);
  const summaries = h.logs.filter((l) => l.includes("[child-notify-recovery] host="));
  assert.match(summaries.at(-1), new RegExp(escapeRe(iso(td1))), "the reconnect recovery keeps the earliest Td");
  h.recovery.dispose();
});

test("dispatch 47: a stale failed result at the attempt cap must not give up a newer episode", async () => {
  const h = makeHarness({ children: [child("c1", { status: "running" })], mergeWindowSeconds: 5 });
  const remote = await h.local.hosts.client(REMOTE);
  let listCalls = 0;
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  remote.agents.list = async () => {
    listCalls++;
    if (listCalls <= 3) throw new Error("simulated transient list failure");
    if (listCalls === 4) {
      await gate;
      throw new Error("simulated transient list failure 4");
    }
    return { entries: [{ agent: child("c1", { status: "running" }) }], pageInfo: { hasMore: false } };
  };
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h); // attempt 1 fails
  h.clock.advance(15_000); await settle(); // attempt 2 fails
  h.clock.advance(15_000); await settle(); // attempt 3 fails; retry #4 armed
  assert.equal(h.sent.length, 0);
  assert.ok(!h.errors.some((l) => l.includes("giving up")));
  h.clock.advance(15_000); await settle(); // attempt 4 in flight (gated), attempts=3
  assert.equal(listCalls, 4);
  // New episode takes over while attempt 4 is in flight: offline, then the stale
  // failure lands, then reconnect with the SAME connectedAt (no fallback rescue).
  h.drive(directory("offline", null));
  releaseGate();
  await settle(); // attempt 4 fails — stale; must not consume/give up the new episode
  assert.ok(!h.errors.some((l) => l.includes("giving up")), "the stale cap failure must not give up the new episode");
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1, "the newer episode still recovers");
  assert.match(h.sent[0].text, /c1/);
  h.recovery.dispose();
});

test("dispatch 47 anchor: a busy re-arm never overwrites a newer episode's merge timer", async () => {
  // Regression anchor (passes before and after the fix): contention re-arms must be
  // cancellable by a newer episode, and the newer episode must deliver exactly once.
  const clock = createClock();
  const sent = [];
  const daemon = createDaemonSend();
  const settings = {
    ...DEFAULT_CROSS_HOST_SETTINGS,
    childNotifyRecoveryEnabled: true,
    childNotifyRecoveryMergeWindowSeconds: 5,
    childNotifyRecoveryPollSeconds: 15,
  };
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const remoteFor = (children, slow) => ({
    agents: {
      list: async () => {
        if (slow) await gate;
        return { entries: children.map((agent) => ({ agent })), pageInfo: { hasMore: false } };
      },
      ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }),
    },
    dispose: async () => {},
  });
  const remotes = {
    "srv-slow": remoteFor([child("slow-c1", { status: "running" })], true),
    "srv-fast": remoteFor([child("fast-c2", { status: "running" })], false),
  };
  const row = (serverId, label, status, connectedAt) => ({ ...hostRow(status, connectedAt), serverId, label });
  const dirBoth = (status, connectedAt) => ({
    self: { serverId: LOCAL, label: "cage" },
    hosts: [row("srv-slow", "slow", status, connectedAt), row("srv-fast", "fast", status, connectedAt)],
  });
  // Phase 2: slow stays online (unchanged connectedAt); only fast flaps.
  const dirFast = (fastStatus, fastConnectedAt) => ({
    self: { serverId: LOCAL, label: "cage" },
    hosts: [row("srv-slow", "slow", "online", iso(BASE + 2000)), row("srv-fast", "fast", fastStatus, fastConnectedAt)],
  });
  let currentDir = dirBoth("online", iso(BASE));
  const local = {
    hosts: {
      list: async () => currentDir,
      observe: () => ({ ready: new Promise(() => {}), subscribe: () => () => {}, release: async () => {} }),
      client: async (serverId) => remotes[serverId],
    },
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { id, status: "idle", archivedAt: null } }),
        send: async (text, options) => { await daemon.send(text, options); sent.push({ parentId: id, text, options }); },
      }),
    },
  };
  const recovery = createChildNotifyRecovery({
    getSettings: () => settings,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    storage: { load: async () => ({}), save: async () => {} },
    log: () => {},
    logError: () => {},
  });
  const drive = (dir) => { currentDir = dir; recovery.ingestDirectory(dir); };
  recovery.attach(local);
  await settle();
  clock.advance(1000);
  drive(dirBoth("offline", null));
  clock.advance(1000);
  drive(dirBoth("online", iso(BASE + 2000)));
  clock.advance(5000); // slow grabs the lock; fast returns busy and re-arms 15s
  await settle();
  assert.equal(sent.length, 0, "slow holds the lock; fast is busy");
  // A NEW fast episode supersedes the busy re-arm: offline, then online again.
  drive(dirFast("offline", null));
  clock.advance(1000);
  drive(dirFast("online", iso(BASE + 8000)));
  releaseGate();
  await settle(); // slow delivers; fast's old busy timer was cancelled by scheduleRecovery
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /slow-c1/);
  clock.advance(5000); // the NEW fast episode's merge window fires
  await settle();
  assert.equal(sent.length, 2, "fast delivers exactly once via the newer episode");
  assert.match(sent[1].text, /fast-c2/);
  clock.advance(30_000);
  await settle();
  assert.equal(sent.length, 2, "no duplicate delivery from a stale busy re-arm");
  recovery.dispose();
});

// ---- Dispatch 51-A G1-01: unique messageId defeats the daemon's permanent dedup conflict ----

test("G1-01: re-drop after an in-flight delivery redelivers newly completed children with a unique messageId (zero conflict)", async () => {
  const h = makeHarness({
    children: [child("c1", { status: "running" })],
    timelines: { c2: timeline(BASE + 7_500, "second outage result", "turn-2") },
    mergeWindowSeconds: 5,
  });
  const remote = await h.local.hosts.client(REMOTE);
  let listCalls = 0;
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const originalList = remote.agents.list;
  remote.agents.list = async (args) => {
    listCalls++;
    if (listCalls === 1) {
      await gate;
      return { entries: [{ agent: child("c1", { status: "running" }) }], pageInfo: { hasMore: false } };
    }
    return originalList(args);
  };
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h); // recovery #1 in flight (gated)
  assert.equal(h.sent.length, 0);
  // Re-drop while recovery #1 is in flight: earliest Td preserved, episode superseded.
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.children.push(child("c2", { status: "idle", updatedAt: iso(BASE + 7_500) }));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 4000)));
  releaseGate();
  await settle(); // recovery #1 delivers M1 (c1 only)
  assert.equal(h.sent.length, 1);
  await fireRecovery(h); // episode 2 delivers M2 (c1 + newly completed c2)
  assert.equal(h.sent.length, 2, "the updated aggregate is delivered, not rejected by the daemon dedup");
  assert.match(h.sent[1].text, /c2/);
  assert.match(h.sent[1].text, /second outage result/);
  assert.notEqual(h.sent[0].options.messageId, h.sent[1].options.messageId, "messageId is unique per delivery");
  assert.ok(!h.errors.some((l) => l.includes("agent_request_key_conflict")), "zero dedup conflict");
  h.recovery.dispose();
});

test("G1-01: two hosts with identical Td delivering to the same parent both succeed (serverId disambiguates)", async () => {
  const clock = createClock();
  const sent = [];
  const daemon = createDaemonSend();
  const settings = {
    ...DEFAULT_CROSS_HOST_SETTINGS,
    childNotifyRecoveryEnabled: true,
    childNotifyRecoveryMergeWindowSeconds: 5,
    childNotifyRecoveryPollSeconds: 15,
  };
  const remoteFor = (cid) => ({
    agents: {
      list: async () => ({ entries: [{ agent: child(cid, { status: "running" }) }], pageInfo: { hasMore: false } }),
      ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }),
    },
    dispose: async () => {},
  });
  const remotes = { "srv-a": remoteFor("a-c1"), "srv-b": remoteFor("b-c1") };
  const row = (serverId, label, status, connectedAt) => ({ ...hostRow(status, connectedAt), serverId, label });
  const dir = (status, connectedAt) => ({
    self: { serverId: LOCAL, label: "cage" },
    hosts: [row("srv-a", "a", status, connectedAt), row("srv-b", "b", status, connectedAt)],
  });
  let currentDir = dir("online", iso(BASE));
  const local = {
    hosts: {
      list: async () => currentDir,
      observe: () => ({ ready: new Promise(() => {}), subscribe: () => () => {}, release: async () => {} }),
      client: async (serverId) => remotes[serverId],
    },
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { id, status: "idle", archivedAt: null } }),
        send: async (text, options) => { await daemon.send(text, options); sent.push({ parentId: id, text, options }); },
      }),
    },
  };
  const recovery = createChildNotifyRecovery({
    getSettings: () => settings,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    storage: { load: async () => ({}), save: async () => {} },
    log: () => {},
    logError: () => {},
  });
  const drive = (d) => { currentDir = d; recovery.ingestDirectory(d); };
  recovery.attach(local);
  await settle();
  clock.advance(1000);
  drive(dir("offline", null)); // both hosts offline at the SAME clock => identical Td
  clock.advance(1000);
  drive(dir("online", iso(BASE + 2000)));
  clock.advance(5000); // merge window: srv-a grabs the lock, srv-b returns busy
  await settle();
  clock.advance(15000); // srv-b busy backoff retry
  await settle();
  assert.equal(sent.length, 2, "both hosts deliver to the same parent");
  assert.ok(sent.every((s) => s.parentId === "parent-1"));
  assert.notEqual(sent[0].options.messageId, sent[1].options.messageId, "serverId makes the messageId unique");
  recovery.dispose();
});

// ---- Dispatch 51-A G1-04 / G1-08: per-parent delivery retry + incremental dedup persistence ----

test("G1-04: a single parent's transient delivery failure triggers a bounded retry that succeeds", async () => {
  const h = makeHarness({
    children: [child("c1", { status: "running" })],
    failSendOnce: ["parent-1"],
    mergeWindowSeconds: 5,
  });
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h); // attempt 1: send throws (transient)
  assert.equal(h.sent.length, 0, "first delivery failed");
  assert.ok(h.errors.some((l) => l.includes("delivery failed")), "failure is logged");
  h.clock.advance(15_000); await settle(); // bounded backoff retry
  assert.equal(h.sent.length, 1, "retry delivers the lost notification");
  assert.match(h.sent[0].text, /c1/);
  h.recovery.dispose();
});

test("G1-04: retry redelivers only the failed parent, never the already-succeeded one", async () => {
  const h = makeHarness({
    children: [child("c1", { status: "running", parent: "p-ok" }), child("c2", { status: "running", parent: "p-bad" })],
    parents: {
      "p-ok": { id: "p-ok", status: "idle", archivedAt: null },
      "p-bad": { id: "p-bad", status: "idle", archivedAt: null },
    },
    failSendOnce: ["p-bad"],
    mergeWindowSeconds: 5,
  });
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h); // p-ok delivered, p-bad failed
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].parentId, "p-ok");
  h.clock.advance(15_000); await settle(); // retry
  assert.equal(h.sent.length, 2, "only the failed parent is redelivered");
  assert.equal(h.sent[1].parentId, "p-bad");
  assert.equal(h.sent.filter((s) => s.parentId === "p-ok").length, 1, "succeeded parent never duplicated");
  h.recovery.dispose();
});

test("G1-04: a delivery failure to a parent that archived meanwhile is rechecked and not futilely retried", async () => {
  const h = makeHarness({
    children: [child("c1", { status: "running" })],
    failSendOnce: ["parent-1"],
    onSendFailure: (id) => { h.parents[id].archivedAt = iso(BASE + 9_000); },
    mergeWindowSeconds: 5,
  });
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h); // main-loop refresh sees alive; send fails; recheck sees archived
  assert.equal(h.sent.length, 0);
  assert.ok(h.refreshCalls.filter((id) => id === "parent-1").length >= 2, "failure triggers a live recheck of the parent");
  h.clock.advance(60_000); await settle(); // well past any backoff
  assert.equal(h.sent.length, 0, "no futile retry to an archived parent");
  h.recovery.dispose();
});

test("G1-04/G1-08: A-class dedup marks are persisted incrementally even when the round ends in a retryable failure", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("c-ok", { status: "idle", updatedAt: iso(td + 1000), parent: "p-ok" }),
      child("c-bad", { status: "running", parent: "p-bad" }),
    ],
    timelines: { "c-ok": timeline(td + 1000, "ok result", "turn-ok") },
    parents: {
      "p-ok": { id: "p-ok", status: "idle", archivedAt: null },
      "p-bad": { id: "p-bad", status: "idle", archivedAt: null },
    },
    failSendOnce: ["p-bad"],
    mergeWindowSeconds: 5,
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h); // p-ok A-class delivered + persisted; p-bad fails => round failed
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].parentId, "p-ok");
  assert.ok(Object.keys(h.dedupStore.records).some((k) => k.startsWith("c-ok@")), "A-class mark persisted incrementally before the failure");
  h.clock.advance(15_000); await settle(); // retry redelivers p-bad
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1].parentId, "p-bad");
  h.recovery.dispose();
});

// ---- Dispatch 134-A G2-CHO-01: a throwing parent refresh is transient, not a missing parent ----
// audit-133-g2 §5: runRecovery used to fold a refresh RPC throw into the same null path as a
// genuinely missing/archived parent and skip it WITHOUT setting hadRetryableDeliveryFailure, so
// the episode returned ok, pendingTd was cleared and the child's completion re-delivery was lost
// forever. A throw must mark the round retryable (bounded 4-attempt / 15s backoff) and log.

test("G2-CHO-01: parent refresh throwing transiently marks the round retryable and the next attempt redelivers", async () => {
  const h = makeHarness({
    children: [child("c1", { status: "running" })],
    failRefreshOnce: ["parent-1"],
    mergeWindowSeconds: 5,
  });
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h); // attempt 1: the parent's refresh RPC throws (transient fault)
  assert.equal(h.sent.length, 0, "first round cannot deliver while the parent state is unknown");
  assert.ok(h.errors.some((l) => l.includes("parent refresh failed")), "transient refresh failure is logged, not silent");
  h.clock.advance(15_000); await settle(); // bounded backoff retry
  assert.equal(h.sent.length, 1, "retry delivers the completion that would otherwise be silently lost");
  assert.match(h.sent[0].text, /c1/);
  h.recovery.dispose();
});

test("G2-CHO-01: refresh returning null (parent truly gone) still skips without arming a retry", async () => {
  const h = makeHarness({
    children: [child("c1", { status: "running", parent: "parent-gone" })],
    parents: {}, // parent-gone absent -> refresh returns null (NOT a throw)
    mergeWindowSeconds: 5,
  });
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 0, "missing parent is skipped");
  assert.ok(!h.errors.some((l) => l.includes("parent refresh failed")), "null is not a transient failure");
  h.clock.advance(60_000); await settle(); // well past any backoff
  assert.equal(h.sent.length, 0, "no futile retry for a truly missing parent");
  h.recovery.dispose();
});

// ---- Dispatch 51-A G1-09: disabled feature stops background polling; re-enable re-arms ----

test("G1-09: disabling stops the hosts.list poll and re-enabling re-arms it (zero idle polling while off)", async () => {
  const h = makeHarness({ children: [], pollSeconds: 5 });
  let listCalls = 0;
  const originalList = h.local.hosts.list;
  h.local.hosts.list = async () => { listCalls++; return originalList(); };
  await start(h);
  const baseline = listCalls;
  h.clock.advance(5000); await settle(); // one poll while enabled
  assert.ok(listCalls > baseline, "poll runs while enabled");
  h.settings.childNotifyRecoveryEnabled = false;
  h.recovery.settingsChanged();
  const offBaseline = listCalls;
  h.clock.advance(60_000); await settle(); // long window while disabled
  assert.equal(listCalls, offBaseline, "zero hosts.list polling while disabled");
  h.settings.childNotifyRecoveryEnabled = true;
  h.recovery.settingsChanged();
  h.clock.advance(5000); await settle();
  assert.ok(listCalls > offBaseline, "poll re-armed after re-enable");
  h.recovery.dispose();
});

// ---- Dispatch 51-A G1-10: listChildren page-cap truncation is surfaced, not silent ----

test("G1-10: reaching the child-list page cap logs a sanitized incomplete-listing warning", async () => {
  const h = makeHarness({ children: [], mergeWindowSeconds: 5 });
  const remote = await h.local.hosts.client(REMOTE);
  // Every page reports hasMore with a fresh cursor, forcing the cap (50 pages).
  let page = 0;
  remote.agents.list = async () => {
    page++;
    return { entries: [{ agent: child(`c${page}`, { status: "running" }) }], pageInfo: { hasMore: true, nextCursor: `cur-${page}` } };
  };
  await start(h);
  h.clock.advance(1000);
  h.drive(directory("offline", null));
  h.clock.advance(1000);
  h.drive(directory("online", iso(BASE + 2000)));
  await fireRecovery(h);
  assert.ok(h.errors.some((l) => l.includes("page cap") || l.includes("incomplete")), "truncation is surfaced as a warning");
  h.recovery.dispose();
});

// ---- Dispatch 65-A R2-G1-01: armPoll single-flight (no duplicate poll chain on re-entrant settingsChanged) ----

test("R2-G1-01: a settings save during an in-flight hosts.list never doubles the poll chain", async () => {
  const h = makeHarness({ children: [], pollSeconds: 10, mergeWindowSeconds: 5 });
  let listCalls = 0;
  let releaseGate = null;
  const originalList = h.local.hosts.list;
  h.local.hosts.list = async () => {
    listCalls++;
    if (listCalls === 2) {
      // The first poll tick's hosts.list stays in flight until the test releases it (a real RPC
      // round-trip; the 0.22.0 hosts.list is async, so the tick's pollTimer is null while it runs).
      return new Promise((resolve) => { releaseGate = () => resolve(directory("online", iso(BASE))); });
    }
    return originalList();
  };
  await start(h); // attach initial hosts.list = call 1; armPoll schedules the first tick
  assert.equal(h.clock.pending(), 1, "one poll timer armed after attach");
  h.clock.advance(10_000); // first tick fires; its hosts.list (call 2) is gated in flight
  await settle();
  assert.equal(listCalls, 2);
  assert.equal(h.clock.pending(), 0, "poll timer is null while the list RPC is in flight");
  // A routine settings save (feature stays enabled) lands while the list is in flight.
  h.recovery.settingsChanged();
  releaseGate();
  await settle();
  assert.equal(h.clock.pending(), 1, "single-flight: exactly one poll timer after the in-flight list settles");
  const before = listCalls;
  h.clock.advance(10_000);
  await settle();
  assert.equal(listCalls - before, 1, "one hosts.list per poll round (no duplicated chain)");
  assert.equal(h.clock.pending(), 1, "still a single poll chain");
  h.recovery.dispose();
});

// ---- Dispatch 76-A (R23, 2026-12-20 user screenshot): never wake stale historical parents ----
// Root cause: every relay reconnect classified pre-outage idle/closed children as D and delivered
// them to long-finished closed parents, fabricating finish notifications. New contract: D is
// counted in logs but never delivered; a C-only batch only reminds an active/waiting parent;
// A/B keep their full original semantics.

test("76-A S1: pure D never wakes any parent (idle/closed child x closed/idle/running parent), D still counted", async () => {
  for (const childStatus of ["idle", "closed"]) {
    for (const parentStatus of ["closed", "idle", "running"]) {
      const td = BASE + 10_000;
      const h = makeHarness({
        children: [child("c-d", { status: childStatus, updatedAt: iso(td - 5000) })],
        parents: { "parent-1": { id: "parent-1", status: parentStatus, archivedAt: null } },
      });
      await start(h);
      h.clock.advance(td - h.clock.now());
      h.drive(directory("offline", null));
      h.drive(directory("online", iso(td + 1000)));
      await fireRecovery(h);
      assert.equal(h.sent.length, 0, `child=${childStatus} parent=${parentStatus}: pure D must not deliver`);
      assert.match(recoveryLog(h), /A=0 B=0 C=0 D=1 parentsNotified=0/, "D stays in the log counters");
      assert.ok(h.logs.some((l) => l.includes("reason=pure-D")), "the skip is logged");
      h.recovery.dispose();
    }
  }
});

test("76-A S1: several pure-D children keep the D=N counter with zero delivery", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("c-d1", { status: "idle", updatedAt: iso(td - 5000) }),
      child("c-d2", { status: "closed", updatedAt: iso(td - 8000) }),
    ],
    parentStatus: "closed",
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 0);
  assert.match(recoveryLog(h), /A=0 B=0 C=0 D=2 parentsNotified=0/);
  h.recovery.dispose();
});

test("76-A S2: pure C with closed or idle-no-wait parent is skipped (log only)", async () => {
  const cases = [
    { id: "parent-1", status: "closed", archivedAt: null },
    { id: "parent-1", status: "idle", archivedAt: null },
    { id: "parent-1", status: "idle", waitingOn: 0, archivedAt: null },
  ];
  for (const parent of cases) {
    const td = BASE + 10_000;
    const h = makeHarness({
      children: [child("c-arch", { status: "idle", archivedAt: iso(td + 1000), updatedAt: iso(td + 1000) })],
      parents: { "parent-1": parent },
    });
    await start(h);
    h.clock.advance(td - h.clock.now());
    h.drive(directory("offline", null));
    h.drive(directory("online", iso(td + 1000)));
    await fireRecovery(h);
    assert.equal(h.sent.length, 0, `parent=${parent.status} waitingOn=${parent.waitingOn ?? 0}: C-only must not wake`);
    assert.match(recoveryLog(h), /A=0 B=0 C=1 D=0 parentsNotified=0/, "C stays in the log counters");
    assert.ok(h.logs.some((l) => l.includes("reason=C-only")), "the skip is logged");
    h.recovery.dispose();
  }
});

test("76-A S2: a C+D batch without A/B is still C-only for the wake gate", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("c-arch", { status: "idle", archivedAt: iso(td + 1000), updatedAt: iso(td + 1000) }),
      child("c-d", { status: "idle", updatedAt: iso(td - 5000) }),
    ],
    parentStatus: "idle",
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 0, "D does not turn a C-only batch into a deliverable one");
  assert.match(recoveryLog(h), /A=0 B=0 C=1 D=1 parentsNotified=0/);
  assert.ok(h.logs.some((l) => l.includes("reason=C-only")), "the skip is logged");
  h.recovery.dispose();
});

test("76-A S3: pure C reminds a running or waiting parent with unsubscribe guidance", async () => {
  const cases = [
    { id: "parent-1", status: "running", archivedAt: null },
    { id: "parent-1", status: "idle", waitingOn: 2, archivedAt: null },
  ];
  for (const parent of cases) {
    const td = BASE + 10_000;
    const h = makeHarness({
      children: [child("c-arch", { status: "idle", archivedAt: iso(td + 1000), updatedAt: iso(td + 1000) })],
      parents: { "parent-1": parent },
    });
    await start(h);
    h.clock.advance(td - h.clock.now());
    h.drive(directory("offline", null));
    h.drive(directory("online", iso(td + 1000)));
    await fireRecovery(h);
    assert.equal(h.sent.length, 1, `parent=${parent.status} waitingOn=${parent.waitingOn ?? 0}: C-only reminds`);
    assert.match(h.sent[0].text, /C 已归档/);
    assert.match(h.sent[0].text, /c-arch/);
    assert.match(h.sent[0].text, /unsubscribe_agent 清理残留订阅/);
    assert.doesNotMatch(h.sent[0].text, /unsubscribe_agent \+ subscribe_agent/, "cleanup only, no rebuild guidance");
    assert.match(recoveryLog(h), /A=0 B=0 C=1 D=0 parentsNotified=1/);
    h.recovery.dispose();
  }
});

test("76-A S4: A+D aggregate delivers A only — no D entry, no D section (closed parent still gets A)", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("c-a", { status: "idle", updatedAt: iso(td + 1000) }),
      child("c-d", { status: "idle", updatedAt: iso(td - 5000) }),
    ],
    timelines: { "c-a": timeline(td + 1000, "the result", "turn-a") },
    parentStatus: "closed",
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1, "A keeps its full semantics even for a closed parent");
  const text = h.sent[0].text;
  assert.match(text, /c-a/);
  assert.match(text, /A 断线期间\/之后已完成/);
  assert.match(text, /the result/);
  assert.doesNotMatch(text, /c-d/, "D entry never rides along");
  assert.doesNotMatch(text, /D 断线前已空闲/, "no D section");
  assert.match(recoveryLog(h), /A=1 B=0 C=0 D=1 parentsNotified=1/);
  h.recovery.dispose();
});

test("76-A S4: B+D aggregate delivers B only — rebuild guidance stays for B, never for D", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("c-b", { status: "running", updatedAt: iso(td + 1000) }),
      child("c-d", { status: "closed", updatedAt: iso(td - 5000) }),
    ],
    parentStatus: "idle",
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1);
  const text = h.sent[0].text;
  assert.match(text, /c-b/);
  assert.match(text, /B 仍在运行/);
  assert.match(text, /unsubscribe_agent \+ subscribe_agent 重建订阅/, "B keeps its rebuild guidance");
  assert.doesNotMatch(text, /c-d/, "D entry never rides along");
  assert.doesNotMatch(text, /D 断线前已空闲/, "no D section");
  assert.match(recoveryLog(h), /A=0 B=1 C=0 D=1 parentsNotified=1/);
  h.recovery.dispose();
});

test("76-A S5: A+C with closed parent delivers A with the C cleanup attached", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("c-a", { status: "idle", updatedAt: iso(td + 1000) }),
      child("c-arch", { status: "idle", archivedAt: iso(td + 1000), updatedAt: iso(td + 1000) }),
    ],
    timelines: { "c-a": timeline(td + 1000, "the result", "turn-a") },
    parentStatus: "closed",
  });
  await start(h);
  h.clock.advance(td - h.clock.now());
  h.drive(directory("offline", null));
  h.drive(directory("online", iso(td + 1000)));
  await fireRecovery(h);
  assert.equal(h.sent.length, 1, "A+C is deliverable regardless of parent state");
  const text = h.sent[0].text;
  assert.match(text, /c-a/);
  assert.match(text, /A 断线期间\/之后已完成/);
  assert.match(text, /c-arch/);
  assert.match(text, /C 已归档/);
  assert.match(text, /unsubscribe_agent 清理残留订阅/);
  assert.match(recoveryLog(h), /A=1 B=0 C=1 D=0 parentsNotified=1/);
  h.recovery.dispose();
});
