import assert from "node:assert/strict";
import { test } from "node:test";
import * as telemetry from "../server/host-telemetry.ts";

/**
 * R123 r2 S-04: short real smoke for the Windows native memory worker.
 * Runs only on win32; on other platforms it skips at runtime (not excluded from the suite).
 */
test("R123r2 S-04 Windows smoke: real native memory worker warms once, answers subsequent queries in-process at low latency, and reports the native basis", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only native worker smoke");
    return;
  }
  try {
    const coldStart = performance.now();
    const first = await telemetry.runWindowsMemoryQuery();
    const coldMs = performance.now() - coldStart;
    const firstMB = telemetry.parseWindowsAvailableMemMB(first);
    assert.ok(Number.isFinite(firstMB) && firstMB > 0, `native worker must return a positive available/commit minimum, got ${first}`);
    assert.equal(typeof telemetry.disposeWindowsMemoryQueryWorker, "function", "worker needs a dispose hook");

    const warmStart = performance.now();
    const second = await telemetry.runWindowsMemoryQuery();
    const warmMs = performance.now() - warmStart;
    assert.ok(telemetry.parseWindowsAvailableMemMB(second) > 0);
    assert.ok(warmMs < 500, `reused worker must be sub-second (in-process request), took ${warmMs.toFixed(1)}ms after cold ${coldMs.toFixed(1)}ms`);

    const sample = await telemetry.sampleAvailableMemMB({ platform: "win32" });
    assert.equal(sample.basis, "windows-min-avail-commit");
    assert.equal(sample.fallback, false);
    assert.ok(sample.availMemMB > 0);
  } finally {
    telemetry.disposeWindowsMemoryQueryWorker?.();
  }
});
