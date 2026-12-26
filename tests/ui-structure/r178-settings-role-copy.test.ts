/**
 * R178 — the rendered settings screen must derive both host role option labels from
 * HOST_ROLE_PROFILES, never from local literals.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check.ts";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state.ts";
import { CrossHostOrchestratorSettings } from "../../client/settings.tsx";
import { HOST_ROLE_PROFILES } from "../../server/capacity-signal.ts";

const props = { theme: { colors: {} }, host: { id: "h", label: "H" }, layout: { compact: false, platform: "web" } } as any;
const pct = (ratio: number) => `${Math.round(ratio * 100)}%`;

test("R178 settings UI: rendered host role options equal the HOST_ROLE_PROFILES formatted copy", async () => {
  resetHarness();
  harness.settingsOverride = undefined;
  const renderer = await renderStructure(h(CrossHostOrchestratorSettings, props));
  try {
    const select = renderer.root.findAll((node: any) => node.type === "SettingsSelect" && node.props?.label === "本机角色画像")[0];
    assert.ok(select, "the rendered settings screen must keep the 本机角色画像 selector");
    const options = select.props.options as Array<{ label: string; value: string }>;
    assert.deepEqual(options.map((option) => option.value), ["interactive", "worker"]);
    const names: Record<string, string> = { interactive: "日常办公机", worker: "后台算力机" };
    for (const option of options) {
      const profile = HOST_ROLE_PROFILES[option.value as keyof typeof HOST_ROLE_PROFILES];
      assert.ok(profile, `rendered option ${option.value} must have an authority profile`);
      assert.equal(
        option.label,
        `${names[option.value]} ${option.value}（CPU 警戒 ${pct(profile.alertCpuThreshold)} / 准入 ${pct(profile.admitThreshold)} / 停派 ${pct(profile.stopThreshold)}，保留 ${profile.baseReserveMB} MB + 警戒缓冲 ${profile.alertMemBufferMB} MB）`,
      );
    }
    assert.equal(options[0].label, "日常办公机 interactive（CPU 警戒 55% / 准入 70% / 停派 82%，保留 3072 MB + 警戒缓冲 2048 MB）");
    assert.equal(options[1].label, "后台算力机 worker（CPU 警戒 65% / 准入 80% / 停派 90%，保留 2048 MB + 警戒缓冲 2048 MB）");
  } finally {
    await unmountStructure(renderer);
  }
});
