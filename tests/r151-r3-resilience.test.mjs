import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { WebSocketServer } from "ws";

/**
 * R151 r3 — real-WebSocket resilience regression suite for the r2 independent review must-fixes.
 *
 * Unlike r2's in-memory transport, every connection here is a genuine loopback WebSocket between
 * the production createHostFactsReader()/createHostClient real DaemonClient and a lightweight peer
 * that speaks the strict Paseo wire protocol (session envelopes, host route frames, plugin RPC).
 * No readHostFacts callback is mocked in any test below.
 */

const T0 = 1_900_000_000_000;
const REMOTE = "srv_r3_remote";
const LOCAL = "srv_r3_local";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, timeoutMs = 1_000) => {
  const start = performance.now();
  while (!predicate()) {
    if (performance.now() - start >= timeoutMs) return false;
    await sleep(10);
  }
  return true;
};

function facts(serverId, label, overrides = {}) {
  return {
    serverId,
    hostname: `${label}-peer`,
    platform: "linux",
    cpuCores: 8,
    cpuUsageRatio: 0.12,
    cpuUsedCores: 0.96,
    cpuPercent: 12,
    cpuReady: true,
    totalMemMB: 65536,
    availMemMB: 40000,
    usedMemMB: 25536,
    memUsageRatio: 25536 / 65536,
    memPercent: 39,
    containerCapped: false,
    capacityState: "open",
    cpuAvg60s: 0.12,
    runningCount: 0,
    dshRunningCount: 0,
    sampledAt: Date.now(),
    ...overrides,
  };
}

function legacyFactsWithoutR151Fields(serverId, label) {
  const full = facts(serverId, label);
  delete full.cpuAvg60s;
  delete full.runningCount;
  delete full.dshRunningCount;
  return full;
}

/** Minimal real WebSocket peer speaking the actual Paseo 0.22.4 protocol used by DaemonClient. */
class RealWsPaseoPeer {
  constructor() {
    this.wss = null;
    this.port = 0;
    this.sockets = new Set();
    this.routesBySocket = new Map();
    this.pendingScopes = new Map();
    this.activeRoutes = new Set();
    this.acceptedConnections = 0;
    this.closedConnections = 0;
    this.routeSequence = 0;
    this.remoteRpcMode = "normal";
    this.openRouteMode = "normal";
    this.silentRpcCalls = 0;
    this.localFacts = facts(LOCAL, "r3-local");
    this.remoteFacts = facts(REMOTE, "r3-remote");
  }

  async start() {
    this.wss = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
    await once(this.wss, "listening");
    this.port = this.wss.address().port;
    this.wss.on("connection", (ws) => this.onConnection(ws));
    return this;
  }

  get url() {
    return `ws://127.0.0.1:${this.port}/ws`;
  }

  get activeConnections() {
    return this.sockets.size;
  }

  onConnection(ws) {
    this.acceptedConnections += 1;
    this.sockets.add(ws);
    this.routesBySocket.set(ws, new Set());
    ws.on("message", (data, isBinary) => {
      if (isBinary) return; // this lightweight peer only needs the JSON control/data frames used here
      this.handleText(ws, data.toString("utf8"));
    });
    ws.on("close", () => {
      this.sockets.delete(ws);
      this.closedConnections += 1;
      for (const routeId of this.routesBySocket.get(ws) ?? []) this.activeRoutes.delete(routeId);
      this.routesBySocket.delete(ws);
      for (const [scopeId, routeId] of this.pendingScopes) {
        if (!this.activeRoutes.has(routeId)) this.pendingScopes.delete(scopeId);
      }
    });
    ws.on("error", () => {});
  }

  deliver(ws, inner) {
    if (ws.readyState !== 1) return;
    ws.send(JSON.stringify({ type: "session", message: inner }));
  }

  serverInfo(serverId, hostname) {
    return {
      type: "status",
      payload: {
        status: "server_info",
        protocolVersion: 1,
        serverId,
        hostname,
        version: "0.22.4",
        features: { connectedHosts: true, hostMultiplexing: true, backgroundAgents: true, backgroundWorkspaces: true },
        capabilities: {},
      },
    };
  }

  emptyAgents(requestId) {
    return { type: "fetch_agents_response", payload: { requestId, entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: "" } } };
  }

  allocateRoute(ws, scopeId = null) {
    this.routeSequence += 1;
    const routeId = `route_r3_${this.routeSequence}`;
    this.activeRoutes.add(routeId);
    this.routesBySocket.get(ws)?.add(routeId);
    if (scopeId) this.pendingScopes.set(scopeId, routeId);
    return routeId;
  }

  closeRoute(ws, routeId = null, scopeId = null) {
    const resolved = routeId ?? (scopeId ? this.pendingScopes.get(scopeId) : null);
    if (scopeId) this.pendingScopes.delete(scopeId);
    if (!resolved) return;
    this.activeRoutes.delete(resolved);
    this.routesBySocket.get(ws)?.delete(resolved);
  }

  handleText(ws, raw) {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.type === "session" && message.message) message = message.message;
    if (message.type === "hello") {
      this.deliver(ws, this.serverInfo(LOCAL, "r3-local"));
      return;
    }
    if (message.type === "fetch_agents_request") {
      this.deliver(ws, this.emptyAgents(message.requestId));
      return;
    }
    if (message.type === "plugin.rpc.invoke.request") {
      this.deliver(ws, { type: "plugin.rpc.invoke.response", payload: { requestId: message.requestId, output: { ...this.localFacts, sampledAt: Date.now() } } });
      return;
    }
    if (message.type === "hosts.list.request") {
      this.deliver(ws, {
        type: "hosts.list.response",
        payload: {
          requestId: message.requestId,
          directory: {
            self: { serverId: LOCAL, label: "r3-local" },
            hosts: [{
              registrationId: "hst_r3_remote", serverId: REMOTE, label: "r3-remote",
              source: { id: "owner", key: "r3" }, metadata: {}, enabled: true, status: "online",
              targetDescription: "mock://r3-lightweight-peer", lastOnlineAt: new Date(T0).toISOString(), nextRetryAt: null, error: null, version: "0.22.4", permissions: ["daemon.read"],
            }],
          },
        },
      });
      return;
    }
    if (message.type === "hosts.route.open.request") {
      if (this.openRouteMode === "silent") {
        // Real peer never acknowledges the route open: handle stays assigned to scopeId until cancel.
        this.allocateRoute(ws, message.scopeId);
        return;
      }
      const routeId = this.allocateRoute(ws, message.scopeId);
      this.deliver(ws, { type: "hosts.route.open.response", payload: { requestId: message.requestId, routeId } });
      return;
    }
    if (message.type === "hosts.route.close.request") {
      this.closeRoute(ws, message.routeId ?? null, message.scopeId ?? null);
      return;
    }
    if (message.type === "hosts.route.frame.request") {
      this.handleRouted(ws, message.routeId, message.data);
    }
  }

  handleRouted(ws, routeId, raw) {
    if (typeof raw !== "string" || !this.activeRoutes.has(routeId)) return;
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.type === "session" && message.message) message = message.message;
    const reply = (inner) => this.deliver(ws, {
      type: "hosts.route.frame",
      payload: { subscriptionId: routeId, data: JSON.stringify({ type: "session", message: inner }), binary: false },
    });
    if (message.type === "hello") {
      reply(this.serverInfo(REMOTE, "r3-remote"));
      return;
    }
    if (message.type === "fetch_agents_request") {
      reply(this.emptyAgents(message.requestId));
      return;
    }
    if (message.type === "plugin.rpc.invoke.request") {
      if (this.remoteRpcMode === "silent") {
        this.silentRpcCalls += 1;
        return; // deliberately never resolves this routed RPC; only closing the route can release it
      }
      reply({ type: "plugin.rpc.invoke.response", payload: { requestId: message.requestId, output: { ...this.remoteFacts, sampledAt: Date.now() } } });
    }
  }

  async close() {
    for (const ws of [...this.sockets]) ws.terminate();
    await new Promise((resolve) => this.wss.close(resolve));
  }
}

const loadProduction = async () => await import("../server/host-facts-client.ts");
const loadHostLoad = async () => await import("../server/host-load.ts");
const loadSettings = async () => await import("../shared/settings.ts");

/** Fake only the unrelated agents listing; facts always come from the real reader + real WS peer. */
function agentsOnlyPaseo(remoteId) {
  return {
    hosts: {
      list: async () => ({
        self: { serverId: LOCAL, label: "r3-local" },
        hosts: [{ serverId: remoteId, label: "r3-remote", enabled: true, status: "online" }],
      }),
      client: async () => ({
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
        dispose: async () => {},
      }),
    },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  };
}

/* ---------------------------------------------------------------------------------------------- */
/* F-01 — origin creation/connect single-flight and dispose race.                                */
/* ---------------------------------------------------------------------------------------------- */

test("R151 r3 F-01 concurrent first reads share one origin; dispose closes it promptly (activeConnections zero, no leak)", async () => {
  const peer = await new RealWsPaseoPeer().start();
  let reader = null;
  try {
    const { createHostFactsReader } = await loadProduction();
    reader = createHostFactsReader({ localConnection: peer.url });
    const results = await Promise.all([reader.read(LOCAL), reader.read(LOCAL), reader.read(LOCAL)]);
    assert.equal(results.length, 3);
    for (const result of results) assert.equal(result.serverId, LOCAL);
    const acceptedForFirstReads = peer.acceptedConnections;
    const disposeStart = performance.now();
    await reader.dispose();
    const disposeResolvedMs = performance.now() - disposeStart;
    const closed = await waitFor(() => peer.activeConnections === 0, 900);
    const totalMs = performance.now() - disposeStart;
    console.log(`[R3-METRIC] F-01 acceptedConnections=${acceptedForFirstReads} activeConnectionsAfterDispose=${peer.activeConnections} disposeMs=${disposeResolvedMs.toFixed(1)} settledMs=${totalMs.toFixed(1)} closed=${closed}`);
    assert.equal(acceptedForFirstReads, 1, "three concurrent first reads must create exactly one origin connection");
    assert.equal(closed, true, "dispose must close the one origin created by concurrent first reads");
    assert.equal(peer.activeConnections, 0, "no WebSocket peer connection may remain after dispose");
    assert.ok(totalMs < 900, `dispose must settle promptly, got ${totalMs.toFixed(1)}ms`);
  } finally {
    await reader?.dispose().catch(() => {});
    await peer.close();
  }
});

test("R151 r3 F-01 dispose race: dispose during unresolved first origin rejects pending reads, closes the in-flight origin and fails new reads closed", async () => {
  const peer = await new RealWsPaseoPeer().start();
  let reader = null;
  try {
    const { createHostFactsReader } = await loadProduction();
    reader = createHostFactsReader({ localConnection: peer.url });
    const pendingReads = [reader.read(LOCAL), reader.read(LOCAL)];
    const start = performance.now();
    const disposePromise = reader.dispose();
    const settled = await Promise.allSettled([...pendingReads, disposePromise]);
    const disposeMs = performance.now() - start;
    const closed = await waitFor(() => peer.activeConnections === 0, 900);
    console.log(`[R3-METRIC] F-01-dispose-race accepted=${peer.acceptedConnections} activeConnections=${peer.activeConnections} disposeMs=${disposeMs.toFixed(1)} settledMs=${(performance.now() - start).toFixed(1)} closed=${closed} readStatuses=${settled.slice(0, 2).map((item) => item.status).join(",")}`);
    assert.equal(settled[2].status, "fulfilled", "dispose must resolve after tracking/closing the in-flight origin");
    assert.equal(settled[0].status, "rejected", "read started before dispose must fail closed rather than resolve on a leaked origin");
    assert.equal(settled[1].status, "rejected");
    assert.equal(closed, true);
    assert.equal(peer.activeConnections, 0, "origin resolved after dispose was requested must already be closed");
    assert.ok(disposeMs < 900, `dispose must not hang awaiting creation, got ${disposeMs.toFixed(1)}ms`);
    const acceptedBeforeNewRead = peer.acceptedConnections;
    await assert.rejects(() => reader.read(LOCAL), /关闭|closed/i, "new reads after dispose fail closed");
    await sleep(60);
    assert.equal(peer.acceptedConnections, acceptedBeforeNewRead, "post-dispose reads must never create another connection");
  } finally {
    await reader?.dispose().catch(() => {});
    await peer.close();
  }
});

/* ---------------------------------------------------------------------------------------------- */
/* F-02 — per-host timeout must cancel the exclusive routed client and release peer route.       */
/* ---------------------------------------------------------------------------------------------- */

test("R151 r3 F-02 silent routed peer: three consecutive per-host timeouts each leave activeRoutes zero, then normal facts recover with no residue", async () => {
  const peer = await new RealWsPaseoPeer().start();
  let reader = null;
  let service = null;
  try {
    const { createHostFactsReader } = await loadProduction();
    const { createHostLoadService } = await loadHostLoad();
    const { crossHostOrchestratorSettingsSchema } = await loadSettings();
    const settings = crossHostOrchestratorSettingsSchema.parse({
      enabled: true,
      controllerLabel: "r3-controller",
      targetHosts: [{ label: "r3-remote", serverId: REMOTE, os: "linux" }],
    });
    reader = createHostFactsReader({ localConnection: peer.url });
    peer.remoteRpcMode = "silent";
    service = createHostLoadService({
      getSettings: () => settings,
      hostFactsReader: reader,
      perHostTimeoutMs: 420,
      overallTimeoutMs: 2_500,
      factsBackoffScheduleMs: [0],
    });
    const paseo = agentsOnlyPaseo(REMOTE);
    const routeCountsAfterEachTimeout = [];
    const durations = [];
    const errorKinds = [];
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const started = performance.now();
      const snap = await service.getSnapshot(paseo, { fresh: true, taskWeight: "heavy" });
      durations.push(Math.round(performance.now() - started));
      const remote = snap.hosts.find((host) => host.serverId === REMOTE);
      routeCountsAfterEachTimeout.push(peer.activeRoutes.size);
      errorKinds.push(`${remote?.status ?? "missing"}:${remote?.error ?? ""}`);
    }
    const activeAfterTimeouts = peer.activeRoutes.size;
    console.log(`[R3-METRIC] F-02 silentRpcCalls=${peer.silentRpcCalls} routeCountsAfterEachTimeout=${JSON.stringify(routeCountsAfterEachTimeout)} activeRoutesAfter3=${activeAfterTimeouts} durationsMs=${JSON.stringify(durations)}`);
    assert.equal(peer.silentRpcCalls, 3, "each attempt reached the real routed plugin RPC and was deliberately left silent");
    assert.deepEqual(routeCountsAfterEachTimeout, [0, 0, 0], "every per-host timeout must cancel its own route before returning");
    assert.equal(activeAfterTimeouts, 0, "no routed handle may accumulate after consecutive per-host timeouts");
    for (const kind of errorKinds) {
      assert.equal(kind.startsWith("error:"), true, `silent facts call must surface as host error, got ${kind}`);
      assert.match(kind, /超时|读取失败/, `error must explain timeout/facts failure, got ${kind}`);
    }

    // Same reader/service/origin: the next host probe after peer recovery must succeed cleanly.
    peer.remoteRpcMode = "normal";
    const recovered = await service.getSnapshot(paseo, { fresh: true, taskWeight: "heavy" });
    const recoveredRemote = recovered.hosts.find((host) => host.serverId === REMOTE);
    console.log(`[R3-METRIC] F-02 recovered status=${recoveredRemote?.status} admitted=${recoveredRemote?.admitted} activeRoutes=${peer.activeRoutes.size}`);
    assert.equal(recoveredRemote?.status, "ok", `recovered host facts must be ok: ${recoveredRemote?.error ?? ""}`);
    assert.equal(recoveredRemote?.admitted, true, "normal lane resumes after the peer answers again");
    assert.equal(peer.activeRoutes.size, 0, "successful call also releases its exclusive route with no stale residue");
    assert.equal(peer.silentRpcCalls, 3, "recovery performed a real new normal response");
  } finally {
    service?.dispose();
    await reader?.dispose().catch(() => {});
    await peer.close();
  }
});

test("R151 r3 F-02 open-route hang: timeout during a silent hosts.route.open cancels scope and leaves activeRoutes zero", async () => {
  const peer = await new RealWsPaseoPeer().start();
  let reader = null;
  try {
    const { createHostFactsReader } = await loadProduction();
    reader = createHostFactsReader({ localConnection: peer.url });
    peer.openRouteMode = "silent";
    const started = performance.now();
    const outcome = await Promise.race([
      reader.read(REMOTE, { timeoutMs: 280 }).then(() => ({ resolved: true }), (error) => ({ resolved: false, error: String(error?.message ?? error) })),
      sleep(1_200).then(() => ({ hung: true })),
    ]);
    const elapsedMs = Math.round(performance.now() - started);
    const active = [...peer.activeRoutes];
    console.log(`[R3-METRIC] F-02-open outcome=${JSON.stringify(outcome)} elapsedMs=${elapsedMs} activeRoutes=${JSON.stringify(active)}`);
    assert.equal(outcome.hung, undefined, "read must settle on the supplied timeout even while openHostRoute never answers");
    assert.equal(outcome.resolved, false, "open-route timeout rejects rather than returning facts");
    assert.match(outcome.error, /超时|timeout/i);
    assert.equal(active.length, 0, "timed-out open must cancel its scope so the peer has no active route");
    assert.ok(elapsedMs < 1_000, `open-route timeout must settle promptly, got ${elapsedMs}ms`);
  } finally {
    await reader?.dispose().catch(() => {});
    await peer.close();
  }
});

/* ---------------------------------------------------------------------------------------------- */
/* F-03 — legacy snapshot without cpuAvg60s/counts must never fall back to short-window CPU.     */
/* ---------------------------------------------------------------------------------------------- */

test("R151 r3 F-03 legacy snapshot over real WS: missing cpuAvg60s/counts is not admitted, recommendedOrder empty, claim denied and reason explains", async () => {
  const peer = await new RealWsPaseoPeer().start();
  let reader = null;
  let service = null;
  try {
    const { createHostFactsReader } = await loadProduction();
    const { createHostLoadService, capacitySignalFromFacts } = await loadHostLoad();
    const { crossHostOrchestratorSettingsSchema } = await loadSettings();
    const settings = crossHostOrchestratorSettingsSchema.parse({
      enabled: true,
      controllerLabel: "r3-controller",
      targetHosts: [{ label: "r3-remote", serverId: REMOTE, os: "linux" }],
    });
    const legacySnapshot = legacyFactsWithoutR151Fields(REMOTE, "r3-remote");
    peer.remoteFacts = legacySnapshot;
    assert.equal("cpuAvg60s" in legacySnapshot, false);

    reader = createHostFactsReader({ localConnection: peer.url });
    service = createHostLoadService({ getSettings: () => settings, hostFactsReader: reader, perHostTimeoutMs: 1_000, overallTimeoutMs: 2_500 });
    const snap = await service.getSnapshot(agentsOnlyPaseo(REMOTE), { fresh: true, taskWeight: "heavy", requireZeroDsh: true });
    const remote = snap.hosts.find((host) => host.serverId === REMOTE);
    assert.ok(remote);
    const metrics = { status: remote.status, factsStale: remote.factsStale, admitted: remote.admitted, reason: remote.reason, cpuAvg60s: remote.cpuAvg60s ?? null, runningCount: remote.runningCount, dshRunningCount: remote.dshRunningCount, recommended: snap.recommendedOrder.map((entry) => entry.serverId), claimGranted: service.tryClaimDispatch(REMOTE, "heavy").granted };
    console.log(`[R3-METRIC] F-03 ${JSON.stringify(metrics)}`);
    assert.equal(remote.status, "ok", "legacy snapshot is still schema-readable, only not admissible");
    assert.equal(remote.factsStale, true, "missing R151 fields must be flagged stale/unreported");
    assert.equal(remote.admitted, false, "legacy missing average must not be admitted");
    assert.equal(typeof remote.cpuAvg60s, "undefined", "missing 60s average is never fabricated from short-window cpuUsageRatio");
    assert.equal(remote.runningCount, null, "missing R151 running count is unreported, never coerced to zero");
    assert.equal(remote.dshRunningCount, null, "missing R151 DSH count is unreported, never coerced to zero");
    assert.match(remote.reason, /均线|升级|未上报/, `blocking reason must clearly mention missing average/old plugin, got ${remote.reason}`);
    assert.deepEqual(snap.recommendedOrder, [], "no host is recommended from a legacy facts snapshot");
    assert.deepEqual(snap.dispatchOrder, []);
    const claim = service.tryClaimDispatch(REMOTE, "heavy");
    assert.equal(claim.granted, false, "claim must be denied for legacy missing-average facts");
    assert.ok(service.getActiveReservations().length === 0);
    // Even without requireZeroDsh the same conservative verdict holds.
    const plain = await service.getSnapshot(agentsOnlyPaseo(REMOTE), { fresh: true, taskWeight: "light" });
    const plainRemote = plain.hosts.find((host) => host.serverId === REMOTE);
    assert.equal(plainRemote.admitted, false);
    assert.deepEqual(plain.recommendedOrder, []);
    const { deriveOrchestratorHostStatus } = await import("../server/doorbell-scheduler.ts");
    assert.deepEqual(deriveOrchestratorHostStatus(remote, { isController: false }), { statusText: "CPU 均线未上报 · 不放行", statusTone: "warn" });
    // Same sweep: even if a snapshot carried an average but omitted the R151 counters, missing
    // counts must remain null and block admission instead of being coerced to zero.
    peer.remoteFacts = { ...legacyFactsWithoutR151Fields(REMOTE, "r3-remote"), cpuAvg60s: 0.12 };
    const missingCounts = await service.getSnapshot(agentsOnlyPaseo(REMOTE), { fresh: true, taskWeight: "heavy", requireZeroDsh: true });
    const missingCountsRemote = missingCounts.hosts.find((host) => host.serverId === REMOTE);
    console.log(`[R3-METRIC] F-03-missing-counts ${JSON.stringify({ admitted: missingCountsRemote?.admitted, runningCount: missingCountsRemote?.runningCount, dshRunningCount: missingCountsRemote?.dshRunningCount, reason: missingCountsRemote?.reason })}`);
    assert.equal(missingCountsRemote.admitted, false);
    assert.equal(missingCountsRemote.runningCount, null);
    assert.equal(missingCountsRemote.dshRunningCount, null);
    assert.match(missingCountsRemote.reason, /未上报运行会话计数|未上报 DSH 运行计数|DSH 计数不可用/);
    assert.deepEqual(missingCounts.recommendedOrder, []);
    assert.equal(service.tryClaimDispatch(REMOTE, "heavy").granted, false);
    assert.deepEqual(deriveOrchestratorHostStatus(missingCountsRemote, { isController: false }), { statusText: "运行计数未上报 · 不放行", statusTone: "warn" });
    assert.equal(capacitySignalFromFacts(legacySnapshot, REMOTE), null, "pure projection must reject missing average rather than use cpuUsageRatio");
    assert.equal(capacitySignalFromFacts({ ...legacySnapshot, cpuAvg60s: null }, REMOTE), null);
    assert.equal(capacitySignalFromFacts({ ...legacySnapshot, cpuAvg60s: Number.NaN }, REMOTE), null);
    assert.equal(capacitySignalFromFacts({ ...legacySnapshot, cpuAvg60s: 0.12 }, REMOTE)?.cpuAvg60s, 0.12, "explicit finite average remains accepted");
  } finally {
    service?.dispose();
    await reader?.dispose().catch(() => {});
    await peer.close();
  }
});
