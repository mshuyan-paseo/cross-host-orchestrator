import assert from "node:assert/strict";
import { test } from "node:test";
import { checkImportBoundary } from "../scripts/check-import-boundary.mjs";

test("every package import reachable from the plugin entries is declared in package.json", () => {
  const result = checkImportBoundary();
  assert.ok(result.scanned.length > 0, "the scan must reach source files from the entries");
  assert.deepEqual(
    result.violations,
    [],
    `undeclared package imports (would fail Paseo's install runtime-boundary build): ${JSON.stringify(result.violations, null, 2)}`,
  );
});

test("the scan reaches the server delivery module and the client settings screen", () => {
  const result = checkImportBoundary();
  const scanned = result.scanned.join("\n");
  assert.match(scanned, /notification-delivery\.ts$/m);
  assert.match(scanned, /settings\.tsx$/m);
});