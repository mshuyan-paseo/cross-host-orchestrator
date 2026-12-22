import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 派单 137-B CHO S7/S1 契约锁（先红后绿）：
 * S7 退役完整性——onControllerHook 死代码（无生产消费者）与 child-notify-recovery 现时态注释清除，
 *     保留 isRecoveryMessage/RECOVERY_MESSAGE_PREFIX 过渡兼容与及时投递核心。
 * S1 浏览器有界收尾——verify-ui after() 移植 SW-01（5s 帽+SIGKILL+closeAllConnections+故障隔离）。
 * 确定性静态回归；真实行为另由 357 单测+16 结构+10 verify:ui 全绿与有界收尾最坏时序探针验证。
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const delivery = readFileSync(join(root, "server", "notification-delivery.ts"), "utf8");
const sanitize = readFileSync(join(root, "server", "sanitize.ts"), "utf8");
const deliveryTest = readFileSync(join(root, "tests", "notification-delivery.test.mjs"), "utf8");
const verifyUi = readFileSync(join(root, "tests", "ui-browser", "verify-ui.mjs"), "utf8");

test("S7: onControllerHook 死代码清除（deps/三处 tap/仅测该钩子的测试）", () => {
  assert.ok(!delivery.includes("onControllerHook"), "notification-delivery 不得残留 onControllerHook");
  assert.ok(!deliveryTest.includes("onControllerHook"), "不得残留仅测无生产消费者钩子的测试");
});

test("S7: child-notify-recovery 现时态注释清除（sanitize/delivery），保留过渡兼容过滤", () => {
  assert.ok(!sanitize.includes("child-notify-recovery"), "sanitize 注释不得再称服务于已删模块");
  assert.ok(!delivery.includes("child-notify-recovery"), "delivery 注释不得现时态引用已删模块");
  assert.match(delivery, /isRecoveryMessage/, "过渡兼容过滤保留");
  assert.match(delivery, /RECOVERY_MESSAGE_PREFIX/, "过渡兼容前缀保留");
});

test("S1: verify-ui after() 移植 SW-01 有界收尾（5s 帽+SIGKILL+closeAllConnections+故障隔离）", () => {
  assert.match(verifyUi, /closeWithTimeout/, "须有有界收尾助手");
  assert.match(verifyUi, /SIGKILL/, "超时须强杀残留浏览器进程");
  assert.match(verifyUi, /closeAllConnections/, "须关 keep-alive 防 server.close 不回调");
  assert.match(verifyUi, /5000/, "须 5s 有限超时");
});
