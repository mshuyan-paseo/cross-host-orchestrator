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
  const dedupStore = { records: opts.initialDedup ?? {} };
  const storage = {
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
        refresh: async () => (parents[id] ? { agent: parents[id] } : null),
        send: async (text, options) => {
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

  return { recovery, clock, sent, logs, errors, storage, dedupStore, settings, drive, remoteDisposed, local, children, parents };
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
  assert.match(text, /before-td/);
  assert.match(text, /running/);
  assert.match(text, /archived/);
  // A group carries the completion excerpt; B/D rebuild; C unsubscribe.
  assert.match(text, /A 断线期间\/之后已完成/);
  assert.match(text, /B 仍在运行/);
  assert.match(text, /C 已归档/);
  assert.match(text, /D 断线前已空闲/);
  assert.match(recoveryLog(h), /A=2 B=1 C=1 D=1/);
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
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /D 断线前已空闲/);
  assert.match(recoveryLog(h), /A=0 B=0 C=0 D=1/);
});

test("C category is filtered by Td: earlier archives ignored, at/after Td kept", async () => {
  const td = BASE + 10_000;
  const h = makeHarness({
    children: [
      child("arch-before", { status: "idle", archivedAt: iso(td - 1000), updatedAt: iso(td - 1000) }),
      child("arch-at", { status: "idle", archivedAt: iso(td), updatedAt: iso(td) }),
      child("arch-after", { status: "idle", archivedAt: iso(td + 2000), updatedAt: iso(td + 2000) }),
    ],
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
