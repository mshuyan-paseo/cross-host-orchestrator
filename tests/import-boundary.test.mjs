// COMMON-R6 §1.3 / A5-L3: the gate must use the TypeScript AST (no regex comment stripping).
// ① real plugin sources pass; ② TSX apostrophes / comment & string fake imports never false-positive;
// ③ undeclared `import type ... from "@getpaseo/client"` is caught; ④ client-reachable runtime
// `node:fs` is caught. The old regex gate false-positived on ② and missed ④.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkImportBoundary } from "../scripts/check-import-boundary.mjs";

function fixture(t, files, pkg = {}) {
  const root = mkdtempSync(join(tmpdir(), "import-boundary-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "boundary-fixture", version: "0.0.0",
    devDependencies: { "@getpaseo/plugin": "0.20.3", typescript: "^5.9.3" },
    ...pkg,
  }, null, 2));
  for (const [file, content] of Object.entries(files)) {
    const abs = join(root, file);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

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

test("② TSX apostrophes and fake imports inside comments/strings produce no false positives", (t) => {
  const root = fixture(t, {
    "index.client.tsx": [
      'import { useState } from "react";',
      '// import fs from "node:fs";',
      '// import evil from "totally-undeclared";',
      '/* require("node:fs"); import("also-undeclared"); */',
      "export default function Screen() {",
      "  const [value] = useState(0);",
      "  return <View>it's fine, don't panic {value}</View>;",
      "}",
      'const note = \'import evil from "string-undeclared"\';',
      "export const shown = note;",
    ].join("\n"),
  });
  const result = checkImportBoundary(root);
  assert.deepEqual(result.violations, [], `apostrophes/string literals must not fabricate imports: ${JSON.stringify(result.violations, null, 2)}`);
});

test("②b TSX apostrophes must not hide a real violation either", (t) => {
  const root = fixture(t, {
    "index.client.tsx": [
      "export default function Screen() {",
      "  return <View>it's fine</View>;",
      "}",
      'import fs from "node:fs";',
      "export const x = fs;",
    ].join("\n"),
  });
  const result = checkImportBoundary(root);
  assert.equal(result.violations.length, 1, "the runtime node:fs import after JSX apostrophes must still be caught");
  assert.equal(result.violations[0].specifier, "node:fs");
});

test("③ an undeclared @getpaseo/client type import is caught even though it is type-only", (t) => {
  const root = fixture(t, {
    "index.server.ts": 'import type { PaseoAgent } from "@getpaseo/client";\nexport default function contribute() { return () => {}; }\n',
  });
  const result = checkImportBoundary(root);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, "@getpaseo/client");
  assert.match(result.violations[0].file, /index\.server\.ts$/);
  assert.match(result.violations[0].reason, /not declared/);
});

test("③b a declared @getpaseo/client import passes", (t) => {
  const root = fixture(t, {
    "index.server.ts": 'import type { PaseoAgent } from "@getpaseo/client";\nexport default function contribute() { return () => {}; }\n',
  }, { dependencies: { "@getpaseo/client": "0.20.3" } });
  assert.deepEqual(checkImportBoundary(root).violations, []);
});

test("④ a runtime node:fs import in a client-reachable file is caught", (t) => {
  const root = fixture(t, {
    "index.client.tsx": 'import { read } from "./client/helper";\nexport default function contribute() { return read; }\n',
    "client/helper.ts": 'import fs from "node:fs";\nexport const read = () => fs.readFileSync;\n',
  });
  const result = checkImportBoundary(root);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0].file, /helper\.ts$/);
  assert.equal(result.violations[0].specifier, "node:fs");
  assert.equal(result.violations[0].side, "client");
  assert.match(result.violations[0].reason, /Node builtins/);
});

test("④b a type-only node: import on the client and runtime node: imports on the server are allowed", (t) => {
  const root = fixture(t, {
    "index.client.tsx": 'import type { Stats } from "node:fs";\nexport type S = Stats;\nexport default function contribute() { return () => {}; }\n',
    "index.server.ts": 'import { readFileSync } from "node:fs";\nexport default function contribute() { return () => { readFileSync; }; }\n',
  });
  assert.deepEqual(checkImportBoundary(root).violations, []);
});

test("host whitelist: @getpaseo/protocol is type-only exempt, runtime use must be declared", (t) => {
  const typeOnly = fixture(t, {
    "index.server.ts": 'import type { Agent } from "@getpaseo/protocol";\nexport type A = Agent;\n',
  });
  assert.deepEqual(checkImportBoundary(typeOnly).violations, []);
  const runtime = fixture(t, {
    "index.server.ts": 'import { something } from "@getpaseo/protocol";\nexport const x = something;\n',
  });
  const result = checkImportBoundary(runtime);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, "@getpaseo/protocol");
});

test("dynamic import(), require() and re-exports are tracked; import-type nodes are type-only", (t) => {
  const root = fixture(t, {
    "index.server.ts": [
      'export { thing } from "undeclared-reexport";',
      'const lazy = () => import("undeclared-dynamic");',
      'const legacy = require("undeclared-require");',
      'type T = import("undeclared-import-type").Thing;',
      "export default function contribute() { return () => { lazy; legacy; }; }",
    ].join("\n"),
  });
  const result = checkImportBoundary(root);
  const packages = result.violations.map((v) => v.package).sort();
  assert.deepEqual(packages, ["undeclared-dynamic", "undeclared-import-type", "undeclared-reexport", "undeclared-require"]);
});
