import assert from "node:assert/strict";
import { test } from "node:test";
import { shouldInjectCrossHostOrchestrator } from "../shared/prompt.ts";
import { DEFAULT_CROSS_HOST_SETTINGS } from "../shared/settings.ts";

function makeRequest(overrides = {}) {
  return {
    provider: "claude",
    background: false,
    purpose: "interactive",
    labels: {},
    ...overrides,
  };
}

const enabledSettings = { ...DEFAULT_CROSS_HOST_SETTINGS, enabled: true };

test("enabled=false does not inject", () => {
  const request = makeRequest();
  assert.equal(shouldInjectCrossHostOrchestrator(request, DEFAULT_CROSS_HOST_SETTINGS), false);
});

test("background=true does not inject", () => {
  const request = makeRequest({ background: true });
  assert.equal(shouldInjectCrossHostOrchestrator(request, enabledSettings), false);
});

test("purpose=history does not inject", () => {
  const request = makeRequest({ purpose: "history" });
  assert.equal(shouldInjectCrossHostOrchestrator(request, enabledSettings), false);
});

test("paseo.parent-agent-id non-empty does not inject", () => {
  const request = makeRequest({ labels: { "paseo.parent-agent-id": "parent-123" } });
  assert.equal(shouldInjectCrossHostOrchestrator(request, enabledSettings), false);
});

test("orchestrator.role=worker does not inject", () => {
  const request = makeRequest({ labels: { "orchestrator.role": "worker" } });
  assert.equal(shouldInjectCrossHostOrchestrator(request, enabledSettings), false);
});

test("dsh-orchestrator.role=worker does not inject", () => {
  const request = makeRequest({ labels: { "dsh-orchestrator.role": "worker" } });
  assert.equal(shouldInjectCrossHostOrchestrator(request, enabledSettings), false);
});

test("claude injects in interactive root session", () => {
  const request = makeRequest({ provider: "claude" });
  assert.equal(shouldInjectCrossHostOrchestrator(request, enabledSettings), true);
});

test("antigravity-forms injects in interactive root session", () => {
  const request = makeRequest({ provider: "antigravity-forms" });
  assert.equal(shouldInjectCrossHostOrchestrator(request, enabledSettings), true);
});

test("any provider injects in interactive root session", () => {
  for (const provider of ["dsh-managed", "openai", "custom-provider"]) {
    const request = makeRequest({ provider });
    assert.equal(shouldInjectCrossHostOrchestrator(request, enabledSettings), true);
  }
});

test("provider undefined still injects when other conditions hold", () => {
  const request = makeRequest({ provider: undefined });
  assert.equal(shouldInjectCrossHostOrchestrator(request, enabledSettings), true);
});

test("labels=null is handled", () => {
  const request = makeRequest({ labels: null });
  assert.equal(shouldInjectCrossHostOrchestrator(request, enabledSettings), true);
});
