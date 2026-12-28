import assert from "node:assert/strict";
import { test } from "node:test";

/** R200 rework #1 stage 3c — S5: DSH policy RPC executors must live in the shared host-resources pool. Lazy import is RED on 3fad432. */
const pool = await import("../client/host-resources-pool.ts");

test("R1-S5 DSH policy executors reuse the shared host-resources pool: same registry, isolated resource polling, exact/unresolved lookup and unregister", async () => {
  assert.equal(typeof pool.registerDshPolicyExecutor, "function", "pool provides policy executor registration");
  assert.equal(typeof pool.getDshPolicyPoolEntries, "function", "pool provides policy entry snapshots");
  assert.equal(typeof pool.resolveDshPolicyBinding, "function", "pool provides policy binding resolution");
  const root = {};
  const resourceCalls = []; const policyCalls = [];
  const resourceOnly = pool.registerHostResourcesExecutor(async () => { resourceCalls.push("resource"); return {}; }, root);
  resourceOnly.setServerId("srv-shared");
  const registration = pool.registerDshPolicyExecutor(
    async () => { policyCalls.push("view"); return { role: "controller" }; },
    async (input) => { policyCalls.push(input); return { role: "controller" }; },
    root,
  );
  registration.setServerId("srv-shared");
  const map = root[pool.HOST_RESOURCES_POOL_KEY];
  assert.ok(map instanceof Map, "policy executors are stored under the one shared pool symbol");
  assert.equal(map.size, 2, "one resource entry + one policy entry share the registry without overwriting");
  assert.equal(pool.getHostResourcesPoolEntries(root).length, 1, "policy-only executors never enter resource polling");
  const policies = pool.getDshPolicyPoolEntries(root);
  assert.equal(policies.length, 1);
  assert.equal(policies[0].serverId, "srv-shared");
  const resolved = pool.resolveDshPolicyBinding("srv-shared", root);
  assert.ok(resolved);
  await resolved.invokeView();
  await resolved.invokeAction({ action: "restore", supplier: "tokenplan" });
  assert.deepEqual(policyCalls, ["view", { action: "restore", supplier: "tokenplan" }]);
  assert.deepEqual(resourceCalls, [], "policy calls never invoke the host-resources executor");
  // Same fallback rules as before: exact serverId, then an unresolved registration, then first.
  const unresolved = pool.registerDshPolicyExecutor(async () => ({ role: "worker" }), async () => ({ role: "worker" }), root);
  const fallback = pool.resolveDshPolicyBinding("srv-other", root);
  assert.equal(fallback.serverId, null, "unresolved registration wins over the first already-bound one");
  assert.equal(pool.resolveDshPolicyBinding("srv-shared", root).serverId, "srv-shared", "exact binding still wins");
  unresolved.unregister();
  assert.equal(pool.resolveDshPolicyBinding("srv-other", root).serverId, "srv-shared");
  registration.unregister();
  assert.equal(pool.getDshPolicyPoolEntries(root).length, 0);
  assert.equal(pool.resolveDshPolicyBinding("srv-shared", root), null);
  assert.equal(pool.getHostResourcesPoolEntries(root).length, 1, "unregistering policy leaves resource entries untouched");
  resourceOnly.unregister();
  assert.equal(pool.getHostResourcesPoolEntries(root).length, 0);
});
