import assert from "node:assert/strict";
import { test } from "node:test";
import { describeError, redactEmails, redactSecrets, sanitizeArchiveWarning, sanitizeErrorText } from "../server/sanitize.ts";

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

test("CHO-05 / 207-B email sweep: every CHO diagnostic funnel masks ordinary e-mail addresses (no plain address leaks through any exit)", () => {
  const addresses = ["alice@example.com", "first.last+tag@sub.example.org", "ops_owner@corp.example.cn", "tiny.tester@b.co"];
  const funnels = [
    ["describeError", (text) => describeError(new Error(text))],
    ["redactSecrets", (text) => redactSecrets(text)],
    ["redactEmails", (text) => redactEmails(text)],
    ["sanitizeErrorText", (text) => sanitizeErrorText(text)],
  ];
  for (const address of addresses) {
    for (const [name, run] of funnels) {
      for (const raw of [`upstream failed for ${address} while connecting`, `同步失败，请联系 ${address} 处理`]) {
        const out = run(raw);
        assert.ok(!out.includes(address), `${name} leaked plain address ${address}: ${out}`);
        assert.ok(!out.includes(address.split("@")[0]), `${name} leaked local part of ${address}: ${out}`);
        assert.ok(out.includes("<REDACTED_EMAIL>"), `${name} uses the CHO email placeholder: ${out}`);
        assert.equal(run(out), out, `${name} stays idempotent`);
        assert.ok(out.length <= 200, `${name} stays bounded`);
      }
    }
  }
  // Recursive structured archive warnings use the same funnel for message and every nested params string.
  const warning = sanitizeArchiveWarning({
    code: "archive.blocked",
    message: "owner alice@example.com must approve",
    params: {
      nested: ["contact first.last+tag@sub.example.org", { depth: 3, email: "ops_owner@corp.example.cn" }],
      count: 2,
      plugin: "cross-host-orchestrator",
    },
  });
  const serialized = JSON.stringify(warning);
  for (const leaked of ["alice@example.com", "first.last+tag@sub.example.org", "ops_owner@corp.example.cn", "alice", "ops_owner"]) {
    assert.ok(!serialized.includes(leaked), `sanitizeArchiveWarning leaked ${leaked}: ${serialized}`);
  }
  assert.equal(serialized.split("<REDACTED_EMAIL>").length - 1, 3, "all three ordinary addresses in message/params are masked");
  assert.equal(warning.message.includes("<REDACTED_EMAIL>"), true);
  assert.equal(warning.params.count, 2, "non-string structural fields stay intact");
  assert.equal(warning.params.plugin, "cross-host-orchestrator");
  assert.equal(warning.params.nested[1].depth, 3);
  // Boundary: an ordinary address straddling the 200-char cap never leaks a fragment.
  const prefix = "neutral ".repeat(20);
  for (const raw of [`${prefix} contact straddling.address@example.com for help`, `${prefix}${"x".repeat(185)} ordinary.person@example.org tail`]) {
    for (const [name, run] of funnels) {
      const out = run(raw);
      assert.ok(out.length <= 200, `${name} boundary output stays <= 200`);
      assert.ok(!out.includes("straddling.address") && !out.includes("ordinary.person"), `${name} boundary leaked address fragment: ${out}`);
      assert.ok(!out.includes("@example."), `${name} boundary leaked domain fragment: ${out}`);
    }
  }
});
