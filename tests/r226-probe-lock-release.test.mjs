import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * R226 — regression lock for the dsh-policy-probe two-try leak.
 *
 * Any early return from runProbe's first try (pickProbeHost -> null, supplier no longer cooling,
 * commitAuthority(leasedCandidate) -> false) used to skip the second try's finally, leaking
 * probing.has(supplier) and probeInFlight=true forever. Every manual/background probe then
 * silently returned at the single-flight guard. These tests fail on da8660d7 and pass after the
 * single outer try/finally fix.
 */
const loadService = () => import("../server/dsh-policy-service.ts");
const T0 = 1_800_000_000_000;
const COOLDOWN = 5 * 60_000;
const FACT = "dsh-orchestrator.get-supplier-failure-facts";
const PROBE = "dsh-orchestrator.probe-supplier-health";
const AUTHORITY_FILE = "dsh-policy-authority.json";

function failure(eventId, kind, occurredAt) {
  return { eventId, kind, occurredAt, httpStatus: null, code: null, sanitizedError: `${kind} from supplier` };
}

function facts(rows, generatedAt) {
  return { generatedAt, suppliers: rows };
}

function row(id, activeFailure = null) {
  return { canonicalSupplierId: id, supplierId: id, lastSuccessAt: null, activeFailure };
}

function probeAvailable(probedAt) {
  return {
    ok: true,
    canonicalSupplierId: "tokenplan",
    supplierId: "tokenplan",
    testedModel: "deepseek-v4.1-flash-1214",
    classification: "available",
    httpStatus: 200,
    code: null,
    sanitizedReason: null,
    latencyMs: 1,
    probedAt,
  };
}

function makePaseo() {
  const state = { remoteOnline: true };
  return {
    state,
    api: {
      hosts: {
        list: async () => ({
          self: { serverId: "home", label: "家-pc" },
          hosts: [
            {
              serverId: "win-1",
              label: "公司-pc",
              enabled: true,
              status: state.remoteOnline ? "online" : "offline",
            },
          ],
        }),
        client: async () => {
          throw new Error("no remote client used by this fixture");
        },
      },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      },
    },
  };
}

function makeReader(handlers) {
  const calls = [];
  return {
    calls,
    count: (method) => calls.filter((call) => call.method === method).length,
    async invoke(serverId, pluginId, method, input = {}, options = {}) {
      calls.push({ serverId, pluginId, method, input: JSON.parse(JSON.stringify(input ?? {})), options });
      const handler = handlers[method];
      if (!handler) throw new Error(`no handler for ${method}`);
      return await handler({ serverId, input, options });
    },
  };
}

async function harness({ kit, reader, targets = [], now, dataDir }) {
  const { createDshPolicyService } = await loadService();
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "cho-r226-probe-"));
  const service = createDshPolicyService({
    getSettings: () => ({ targetHosts: targets }),
    getRole: () => "controller",
    hostFactsReader: reader,
    delivery: { async sendQueuedNotice() { return true; } },
    now,
    dataDir: dir,
    authorityServerId: "ctrl-home",
    autoStart: false,
    manualProbeThrottleMs: 0,
    paseo: kit.api,
  });
  return {
    service,
    dir,
    dispose() {
      service.dispose();
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };
}

test("R226 probe lock: pickProbeHost -> null releases probing + probeInFlight so the next probe is delivered", async () => {
  const kit = makePaseo();
  let now = T0;
  const reader = makeReader({
    [FACT]: ({ serverId }) => {
      if (serverId === "win-1") return facts([row("tokenplan", failure("e1", "supplier_unavailable", T0 - 1))], T0);
      throw new Error("dsh-orchestrator is not installed on home");
    },
    [PROBE]: ({ input }) => {
      assert.equal(input.supplierId, "tokenplan");
      return probeAvailable(now);
    },
  });
  const h = await harness({ kit, reader, targets: [{ serverId: "win-1", label: "公司-pc" }], now: () => now });
  try {
    await h.service.refreshFacts();
    assert.equal(h.service.getView().suppliers[0].state, "cooldown");
    // The only host that ever reported this supplier is offline, so pickProbeHost resolves null.
    kit.state.remoteOnline = false;
    // Stay inside the original cooldown window so the only thing blocking creation is the
    // persisted/in-flight state under test, not natural expiry.
    now = T0 + COOLDOWN;
    await h.service.handleAction({ action: "probe", supplier: "tokenplan" });
    assert.equal(reader.count(PROBE), 0, "no host was eligible for the first probe");
    const afterMissingHost = h.service.getView().suppliers[0];
    assert.equal(afterMissingHost.state, "cooldown");
    assert.equal(afterMissingHost.probing, false, "early return pickProbeHost=null must release the visible probing flag");
    assert.equal(afterMissingHost.holding, false, "no in-flight lease was committed");
    assert.ok(afterMissingHost.nextProbeAt >= now, "inconclusive no-host pass still schedules the bounded retry");
    // Repair connectivity and probe again: a leaked rt.probing/rt.probeInFlight would silently return.
    kit.state.remoteOnline = true;
    now += 1;
    await h.service.handleAction({ action: "probe", supplier: "tokenplan" });
    assert.equal(reader.count(PROBE), 1, "second probe must actually reach the recovered host");
    const recovered = h.service.getView().suppliers[0];
    assert.equal(recovered.state, "available");
    assert.equal(recovered.probing, false);
  } finally {
    h.dispose();
  }
});

test("R226 probe lock: commitAuthority(leasedCandidate) -> false releases probing + probeInFlight so a later probe succeeds", async () => {
  const kit = makePaseo();
  let now = T0;
  const reader = makeReader({
    [FACT]: () => facts([row("tokenplan", failure("e1", "supplier_unavailable", T0 - 1))], T0),
    [PROBE]: ({ serverId }) => {
      assert.equal(serverId, "home");
      return probeAvailable(now);
    },
  });
  const h = await harness({ kit, reader, targets: [], now: () => now });
  try {
    await h.service.refreshFacts();
    assert.equal(h.service.getView().suppliers[0].state, "cooldown");
    // Make the next authority commit fail without corrupting the in-memory authority: a directory
    // at the authority file path rejects both POSIX and Windows rename(tmp, file).
    const authorityPath = join(h.dir, AUTHORITY_FILE);
    rmSync(authorityPath, { force: true });
    mkdirSync(authorityPath);
    // Stay inside the original cooldown window so the only thing blocking creation is the
    // persisted/in-flight state under test, not natural expiry.
    now = T0 + COOLDOWN - 1_000;
    await h.service.handleAction({ action: "probe", supplier: "tokenplan" });
    assert.equal(reader.count(PROBE), 0, "lease commit failure must abort before the health RPC");
    const afterFailedLease = h.service.getView().suppliers[0];
    assert.equal(afterFailedLease.state, "cooldown");
    assert.equal(afterFailedLease.holding, false, "failed lease commit persisted no hold");
    assert.equal(afterFailedLease.probing, false, "early return after commitAuthority=false must release the visible probing flag");
    // Repair persistence and retry. Old code kept rt.probing + rt.probeInFlight set and skipped runProbe.
    rmSync(authorityPath, { recursive: true, force: true });
    now += 1;
    await h.service.handleAction({ action: "probe", supplier: "tokenplan" });
    assert.equal(reader.count(PROBE), 1, "second probe must not be blocked by the leaked single-flight flags");
    const recovered = h.service.getView().suppliers[0];
    assert.equal(recovered.state, "available");
    assert.equal(recovered.probing, false);
    assert.equal(recovered.lastProbeClassification, "available");
  } finally {
    h.dispose();
  }
});
