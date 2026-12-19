# Changelog

## v0.6.4

- 返工：修正 v0.6.3 把 closed 当终态的误判。0.22.0 中 closed 会话可恢复（send_agent_prompt 续派），daemon 重启后加载的会话一律为 closed 且保留 updatedAt，provider 撤下会关闭其全部会话。closed 改为与 idle/error 同一条 Td/timeline tail 判定：最后一轮在断线时刻之后结束（timeline 不可读时以 updatedAt≥Td 代替）按 A 类补发最后一轮结果（附摘要与 closed 标注、send_agent_prompt 续派恢复指导、重建订阅指导）；否则归 D，与 idle 相同处理。
- 删除 E 类及「不会再产生完成通知/无需重建后等待」文案；error 处理保持 v0.6.3 做法。
- 测试：改写 E 类两个用例，新增三个 closed 用例与一条全局文案断言；全套 292 用例通过。

## v0.6.3

- 派单 44：error 子会话按 A 类补发（附最后回复摘要与「子会话已报错结束」文案）；恢复争锁不再计入 attempts；runRecovery 增加 120 秒总预算（超预算按一次失败退避重试）；notification-delivery 注入节流后的失败/恢复日志；去重存储 load/save 首次失败留脱敏日志。
- 注：本版对 closed 的 E 类判断有误，已在 v0.6.4 修正。
