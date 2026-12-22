import assert from "node:assert/strict";
import { test } from "node:test";
import { describeError, redactSecrets } from "../server/sanitize.ts";

test("redactSecrets strips Bearer tokens", () => {
  const out = redactSecrets("upstream rejected Authorization: Bearer sk-live-ABCDEF1234567890abcdef");
  assert.ok(!out.includes("sk-live-ABCDEF1234567890abcdef"));
  // Dispatch 144-H: shared strong key/value semantics mask the Authorization value and token.
  assert.match(out, /Authorization: <REDACTED> <REDACTED>/);
});

test("redactSecrets strips URL-embedded credentials but keeps the host", () => {
  const out = redactSecrets("dial https://user:pass123@host.example:6767/ws failed");
  assert.ok(!out.includes("pass123"));
  assert.ok(!out.includes("user:pass123"));
  assert.match(out, /:\/\/<REDACTED>@host\.example/);
});

test("redactSecrets strips credential key=value pairs", () => {
  for (const pair of ["api_key=SECRETVALUE123", "token: SECRETVALUE123", "password=SECRETVALUE123", "secret=SECRETVALUE123"]) {
    const out = redactSecrets(`boom ${pair} trailing`);
    assert.ok(!out.includes("SECRETVALUE123"), pair);
    assert.match(out, /<REDACTED>/);
  }
});

test("redactSecrets strips long secret-like runs (>=32 chars)", () => {
  const longSecret = "a".repeat(40);
  const out = redactSecrets(`failure ${longSecret} end`);
  assert.ok(!out.includes(longSecret));
  assert.match(out, /<REDACTED>/);
});

test("describeError redacts BEFORE the 200-char cap so a boundary-straddling secret cannot leak", () => {
  // Place a Bearer token so it straddles the 200-character slice boundary (varied prefix so the
  // long-run rule does not mask the boundary case).
  const prefix = "lorem ipsum dolor sit amet ".repeat(7);
  const secret = "sk-live-BOUNDARYSECRET1234567890abcdef";
  const message = `${prefix} Bearer ${secret} tail`;
  const out = describeError(new Error(message));
  assert.ok(out.length <= 200, "bounded to strictly <= 200 chars with the ellipsis counted inside");
  assert.ok(out.endsWith("…"));
  assert.ok(!out.includes("BOUNDARYSECRET"), "no partial secret leaks across the boundary");
  assert.ok(!out.includes(secret));
});

test("describeError handles non-Error values and keeps short clean messages intact", () => {
  assert.equal(describeError("disk write failed"), "disk write failed");
  assert.equal(describeError(new Error("simulated transient list failure")), "simulated transient list failure");
  assert.equal(describeError(42), "42");
});
