# Changelog

## v0.6.5

- 修复（派单 47-X §1）：in-flight 恢复吞掉新 episode 的竞态。HostWatch 新增单调递增 episodeSeq，在新断线、episode 挂起期间再次掉线/消失、合并窗口（重）武装、开关停用各边界推进；attemptRecovery 入口捕获代号，返回后若 episode 已更替则整体丢弃旧结果（ok/busy/failed 一律不清 pendingTd、不动 attempts、不覆盖新 episode 的定时器），新 episode 由自己的合并窗口定时器驱动。
- 修复（派单 47-X §2 / R17 报告 R1-1）：notification-delivery 的 attach 恢复日志不再由微任务过早判定成功。新增 attachGeneration（teardown 递增），queue onError / timeline ready / refresh / onTimeline / onAgentUpdate 均按代号守卫，旧轮迟到的异步失败不再误拆新订阅；恢复日志改由 timelineSub.ready 与 handle.refresh() 双双异步确认成功且期间未 teardown 后才打出，持续异步建立失败严格节流（首条 + 每第 10 条），不再出现成对的假恢复+失败日志。
- 文档（派单 47-X §3 / R17 报告 R1-2）：修正 4 处「daemon 重启后一律 closed」的不准确表述为 0.22.0 真实行为：启动恢复只把 running/initializing 改写为 closed，idle/error/closed 保留 lastStatus；存储态事件以 lifecycle=closed 发射而列表投影返回 lastStatus；closed 与 idle/error 共用同一条 Td + timeline tail 路径，故无论重启后列表呈现何种状态，断线期间完成的子会话都按 A 类正确补发。
- 测试：新增 5 个先红后绿用例（episode 竞态 3：在途 ok 不清新 episode / 在途 ok 时主机仍离线保留 pendingTd / 达上限的旧失败不放弃新 episode；异步建立日志 2：25 轮宏任务延迟失败 0 条假恢复且失败日志恰 3 条、旧轮迟到 refresh 失败不误拆新订阅）与 1 个 busy 重排锚用例；全套 298 用例通过。

## v0.6.4

- 返工：修正 v0.6.3 把 closed 当终态的误判。0.22.0 中 closed 会话可恢复（send_agent_prompt 续派），provider 撤下会关闭其全部会话；daemon 重启时启动恢复只把 running/initializing 改写为 closed，idle/error/closed 保留 lastStatus（存储态事件以 lifecycle=closed 发射，列表投影返回 lastStatus），updatedAt 保留（重启表述已按 R17 R1-2 于 v0.6.5 修正）。closed 改为与 idle/error 同一条 Td/timeline tail 判定：最后一轮在断线时刻之后结束（timeline 不可读时以 updatedAt≥Td 代替）按 A 类补发最后一轮结果（附摘要与 closed 标注、send_agent_prompt 续派恢复指导、重建订阅指导）；否则归 D，与 idle 相同处理。
- 删除 E 类及「不会再产生完成通知/无需重建后等待」文案；error 处理保持 v0.6.3 做法。
- 测试：改写 E 类两个用例，新增三个 closed 用例与一条全局文案断言；全套 292 用例通过。

## v0.6.3

- 派单 44：error 子会话按 A 类补发（附最后回复摘要与「子会话已报错结束」文案）；恢复争锁不再计入 attempts；runRecovery 增加 120 秒总预算（超预算按一次失败退避重试）；notification-delivery 注入节流后的失败/恢复日志；去重存储 load/save 首次失败留脱敏日志。
- 注：本版对 closed 的 E 类判断有误，已在 v0.6.4 修正。
