import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";

/**
 * 派单 188 / 192：Paseo 0.22.4 SDK 对齐锁与发版版本元数据一致性。
 * - package.json.version、package-lock.json.version、package-lock.json.packages[""].version
 *   彼此相等且为合法 semver，并与 paseo-plugin.json 描述前缀 `v<version> ·` 一致
 *   （不再硬编码插件版本：待验收开发阶段为 0.7.4，release.mjs 发版提交为 0.7.5）；
 * - package.json 的 @getpaseo/plugin 精确对齐 0.22.4；
 * - package-lock.json 根声明与 @getpaseo/{plugin,client,protocol,relay} 四个包同步 0.22.4，不引入 zod-aot；
 * - paseo-plugin.json 的 requirements.paseo 为 >=0.22.4（派单 207-B / X-01 随四机稳定 0.22.4 抬升）；
 * - node_modules 实际安装的 SDK 版本等于声明 pin。
 */

const readJson = (relativePath) => JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
const SDK_PIN = "0.22.4";
const PASEO_FLOOR = ">=0.22.4";
const GETPASEO_PACKAGES = ["plugin", "client", "protocol", "relay"];
const STABLE_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

test("派单188/192/207B SDK pin: package.json/lock/paseo-plugin.json 版本一致且为合法 semver，精确锁定 @getpaseo/plugin 0.22.4，requirements.paseo 为 >=0.22.4", () => {
  const pkg = readJson("../package.json");
  const lock = readJson("../package-lock.json");
  const manifest = readJson("../paseo-plugin.json");
  assert.equal(typeof pkg.version, "string", "package.json.version 必须是字符串");
  assert.match(pkg.version, STABLE_SEMVER, "package.json.version 必须是合法稳定 semver（X.Y.Z）");
  assert.equal(lock.version, pkg.version, "package-lock.json.version 与 package.json.version 必须一致");
  assert.equal(lock.packages?.[""]?.version, pkg.version, "package-lock.json.packages[\"\"].version 与 package.json.version 必须一致");
  assert.ok(
    manifest.description.startsWith(`v${pkg.version} ·`),
    `paseo-plugin.json 描述前缀必须为 v${pkg.version} ·，与 package.json.version 一致`,
  );
  assert.equal(pkg.devDependencies?.["@getpaseo/plugin"], SDK_PIN, "devDependency 精确锁定 @getpaseo/plugin 0.22.4");
  assert.equal(pkg.dependencies?.["@getpaseo/plugin"], undefined, "不把 @getpaseo/plugin 挪进运行时 dependencies");
  assert.equal(manifest.requirements?.paseo, PASEO_FLOOR, "清单 requirements.paseo 为 >=0.22.4（与共享母版 REQUIRED_PASEO 一致）");
});

test("派单188/192 SDK lock: package-lock.json 根声明与四个 @getpaseo 包同步 0.22.4，且未引入 zod-aot", () => {
  const lock = readJson("../package-lock.json");
  assert.equal(lock.lockfileVersion, 3);
  assert.equal(lock.packages?.[""]?.devDependencies?.["@getpaseo/plugin"], SDK_PIN, "lock 根 devDependencies 同步 0.22.4");
  for (const name of GETPASEO_PACKAGES) {
    const key = `node_modules/@getpaseo/${name}`;
    const entry = lock.packages?.[key];
    assert.ok(entry, `lock 必须包含 ${key}`);
    assert.equal(entry.version, SDK_PIN, `${key} 版本同步 0.22.4`);
    assert.equal(entry.resolved, `https://registry.npmjs.org/@getpaseo/${name}/-/${name}-${SDK_PIN}.tgz`, `${key} 解析地址同步 0.22.4`);
    assert.match(entry.integrity ?? "", /^sha512-/, `${key} 保留完整性摘要`);
  }
  const getpaseoKeys = Object.keys(lock.packages).filter((key) => key.includes("@getpaseo/"));
  assert.deepEqual(
    getpaseoKeys.map((key) => key.replace("node_modules/@getpaseo/", "")).sort(),
    [...GETPASEO_PACKAGES].sort(),
    "lock 仅含 @getpaseo/{plugin,client,protocol,relay} 四个包",
  );
  assert.ok(!Object.keys(lock.packages).some((key) => key.includes("zod-aot")), "lock 不引入 zod-aot");
});

test("派单188 SDK installed: node_modules 实际安装的 SDK 与声明 pin 一致为 0.22.4", () => {
  // Resolve the installed package via Node module lookup so the check also works on the release.mjs
  // materialized target tree (under .git), where tests/../node_modules does not exist.
  const require = createRequire(import.meta.url);
  const lifecycleEntry = require.resolve("@getpaseo/plugin/internal/lifecycle");
  const installed = JSON.parse(readFileSync(resolve(dirname(lifecycleEntry), "..", "..", "package.json"), "utf8"));
  assert.equal(installed.version, SDK_PIN, "已安装 @getpaseo/plugin 必须与声明 pin 一致");
});
