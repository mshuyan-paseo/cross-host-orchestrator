# cross-host-orchestrator（Paseo 跨主机主控插件）

完整能力、版本历史与需求台账见 [OVERVIEW.md](OVERVIEW.md)、[CHANGELOG.md](CHANGELOG.md) 与 [REQUIREMENTS.md](REQUIREMENTS.md)。

## 运行环境（R226 Wave 2B）

本插件仅支持 Paseo `>=0.23.0`：`contribute(server)` 启动时严格要求 `server.paseo` 服务身份，缺失即 fail-closed，不再保留 0.22.4 的惰性捕获回退。SDK 精确锁定 `@getpaseo/plugin@0.23.1` / `@getpaseo/client@0.23.1`（传递 `@getpaseo/protocol@0.23.1` / `@getpaseo/relay@0.23.1`，`package-lock.json` 同步；插件自身版本保持 `0.14.0`）；所有管理类 RPC 显式声明 `permissions: ["daemon.manage"]`（沿用原有 Owner-only 权限边界）。

## R200 DSH 供应商策略：跨机镜像交付边界（返工 #1 A1）

主控（controller）是唯一权威写者，工作机（worker）只读保存并原子落盘主控推送的镜像。

- **新工作机/离线工作机在拿到第一份权威镜像之前按“无限制”放行**：这与旧版本没有 DSH 策略能力时的行为一致（fail-open）。工作机不会主动拉取或猜测主控状态；因此主控离线、或工作机刚加入还未完成第一次 `sync-dsh-policy` 时，新派发的 `dsh-managed` 不会被本机镜像拦截。
- **收敛机制**：主控为每台工作机在内存记录已确认收到的版本 `(authorityServerId, authorityEpoch, revision)`；只有工作机返回 `accepted:true` 且 revision 不低于已发送版本才记为已送达。后台每个周期对账，在线但未确认当前版本的工作机重新推送；传输失败/超时按指数退避（1s 起，上限 60s）。主机目录变化（重新上线或新加入）立即触发一次对账，新工作机通常在数秒内收到当前策略。主控重启后所有确认视为未确认，会重新补发一轮。
- **冲突收敛**：工作机拒绝时会附带自己的当前版本元组。若工作机版本领先（例如主控重装后时钟/epoch 更小），主控持久化提升自己的 `authorityEpoch`（高于工作机）并递增 revision 后立即重发，不会死锁。
- **持久化失败（S9）**：主控状态迁移先在候选文档上原子写盘，成功后才替换内存、递增 revision 并广播；写盘失败时状态/revision/镜像都不前进，下一周期重试。工作机镜像写盘失败时返回 `accepted:false` 且不更新内存镜像。

## R200 Antigravity 派发档位边界（返工 #1 A4）

Paseo v0.23.x 没有“修改档位之前”触发的 `agent.update.before` 钩子，因此本插件**不宣称静态硬上限**；实际边界是“创建/打开时硬拒 + 运行期被调高后立即自动纠正”：

- **白名单与创建/打开硬拒**：带 CHO 派发标签的 `antigravity`/`antigravity/*` 会话只允许显式 `none`/`minimal`/`low`/`medium`/`high` 或不传该档位；`xhigh`/`max` 及任何未知/未来档位一律按超过上限 fail-closed 拒绝。真实 `agent.create.before` 看不到 labels，对超限的 AG 创建先写私有 pending 标记，再由同模块独立的 `agent.open.before` 根据宿主权威 `labels` 硬拒；创建钩子只信显式标签容器，不从任意 `metadata.requirement` 推断派发身份。无派发标签的手工会话/顶层主控不被拦截。
- **运行期立即纠正**：创建后若有人（如 `update_agent`）把已派发 AG 会话调到白名单之外，运行在**该会话所在主机**上的插件实例通过官方 `agent_update` 流（自有 `agents.list({includeBackground:true, subscribe:{}, sort, page})` 订阅，基线分页显式不可变排序 `created_at asc`）与单一全局 `paseo.agents.subscribe` 监听观察到超限档位（R239 起不再为每个会话注册 `PaseoAgentHandle.subscribe`，0.23.1 中那只会向同一 `agentListeners` 重复注册回调），调用固定长命服务身份 `server.paseo.agents.ref(agentId).applyConfig({ thinkingOptionId: "high" })` 立即改回 `high`（0.23.x 服务端与旧 setter 汇入同一 `AgentConfigSession -> AgentManager.applyAgentConfig` 实时热改路径，不重开 runtime），记一条脱敏日志并让本机策略视图的 `agTierCorrections.count` 加一。手工会话/顶层主控没有派发标签，一律不碰；每台主机只纠正本机会话。提示词禁止对已派发 AG 使用 `update_agent` 调高档位。
- **防死循环**：同一会话在滚动 60 秒内已被纠正 3 次后再次超限，停止自动纠正并记一条告警，策略视图 `agTierCorrections.haltedAgents` 标出该 agentId 及恢复时间；窗口过后才可能重新自动纠正。
- **观察资源释放**：插件卸载/服务 dispose 时取消待触发的重试定时器、释放官方 `agent_update` 自有流订阅与唯一全局本地监听并忽略之后事件；基线去重集合仅在建链分页期间短暂存在，成功 attach 或清理/失败中止即置空释放，稳态监听不保留任何无关事件缓存；R226 已删除独立 loopback `server/ag-tier-official-client.ts`，不再懒创建任何官方思考档位客户端。纠正计数与停机标记仅是本机进程内存，用于运行期保护。
- **上游需求**：建议 Paseo 增加真正的 `agent.update.before` 钩子，草稿保存在交付物 `artifacts/work-cho-r200-s2/upstream-hook-request.md`（仅草稿，未提交上游）。
