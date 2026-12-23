# 跨主机统筹主控 — 原始需求档案

- 插件 ID：`cross-host-orchestrator`
- 最后更新：`2026-12-24`（派单 192：主控批准修正 `tests/sdk-pin.test.mjs` 版本一致性断言并完成 `v0.7.5` 零绕过发版。pin 测试不再硬编码插件版本，改为断言 `package.json.version`、`package-lock.json.version`、`package-lock.json.packages[""].version` 三者相等且为合法稳定 semver，并与 `paseo-plugin.json` 描述前缀 `v<version> ·` 一致；完整保留 `@getpaseo/plugin` 与传递包精确 `0.22.4`、四包解析地址/完整性、仅四包、无 `zod-aot`、`requirements.paseo >=0.22.2` 与实际安装版本断言。修正单独提交并普通推送 `origin/feat/r50-subagent-card-rule`；随后从该提交新建 Git 外干净克隆 `release-clone-v075-r2` 运行原版 `scripts/release.mjs 0.7.5`，发版提交上复测 `tests/sdk-pin.test.mjs` 与 `check-docs` 全绿后以 `git push --atomic` 普通推送 `dev`、`main`、`v0.7.5`，不安装任何主机。前次：派单 188 / R50 配套：`cross-host-orchestrator` 主控提示词新增第五节第 6 条「待确认卡片分工（硬性约束）」——严禁子会话直接向用户弹出待确认卡片（服务端程序级硬拦截，子会话调用必被拒）；执行会话/子会话遇需拍板、补充信息或歧义一律停手向父会话/主控汇报；主控在权限与事实范围内能自行判断的直接代答推进，确需用户拍板的由主控在顶层主会话调用 `request_user_choices`（统一进入「待确认 · N」胶囊，单选/多选/纯问答合一）；发卡后不依赖用户回复的任务可继续并行推进无需干等，用户已聊天直接答复或问题过时调用 `resolve_user_choices` 按 `cardId` 撤回；同步新增 REQ-11。SDK devDependency `@getpaseo/plugin` 及传递 `@getpaseo/{client,protocol,relay}` 精确 `0.22.3`→`0.22.4` 并同步 lock 与 pin 测试；插件自身 version 保持 `0.7.4`，清单 `requirements.paseo` 保持 `>=0.22.2`，暂不合入 dev/main、不发版、不打 tag、不安装主机，仅推送验收分支 `feat/r50-subagent-card-rule` 待授权发版 `v0.7.5`。前次：派单 166 乙 / 难题升级链：DSH 默认实时目录最新 DeepSeek、AI 只选推理等级；唯一例外是第四节第 3 条难题升级与用户当次指定模型；最高档连续两轮未完成主体后先归档旧会话再建新会话并细化派单，可升级最新 qwen max，千问返工两轮仍不达标或不可用转 `antigravity/gemini-4-neon`，再不行汇报用户；GLM 不进入升级链；仅改提示词、需求档案与测试，共用分级文字与固定 SHA-256 不变。前次：派单 154-A / F-154A-01+F-154A-02：两仓拆分唯一共用分级文字 `SCHEDULING_THINKING_TIERS`（固定 SHA-256 `ee9d89c6…34c88d8e`，测试对实际导出/实际渲染文字计算并比对）与 dsh 派发入口专属「通过 dsh_dispatch 派发时省略则默认 high。」；CHO 的显式传档/不得省略或 auto 规则独立成句且只约束 `create_agent` 派单；dsh 第 6、7 条限定本机约束并在同机共注入跨主机主控规则时按跨主机主控规则处理跨主机派单与降级。前次：派单 144-M / CHO01 共享脱敏；143-B CHO02/03/04）；同日发版前依赖对齐（单独提交）：`@getpaseo/plugin` 及传递 `@getpaseo/{client,protocol,relay}` 精确 `0.22.2`→`0.22.3`（与开发/发版宿主一致，两版接口逐字节相同），清单 `requirements.paseo` 保持 `>=0.22.2`。
- 维护规范：遵循 `paseo-island/requirements-spec.md`；凡需求新增、修改、纠偏或退役，须在同一次改动提交中同步更新本文件及对应自动化测试绑定。

## 需求条目

### REQ-01：子会话排队结果在主控回合运行中及时送达（工具间隙尽快插入、超等待秒数强制插入）
- 状态：`active`
- 来源：用户原始指令（2026-12-20 线上截图复现排队通知近 10 分钟未插入，派单 51-A 增补必修 G1-00；artifacts/goal-zero/fix-51a/report-51a.md §八）；核心语义另见历史提交与文档还原（OVERVIEW.md「及时投递」段，待用户核对）。
- 原始需求：主控会话正在运行时，子会话完成后排队的结果通知应当尽快被主控看到——在两次工具调用的间隙立即插入；若长时间没有工具间隙，超过配置的等待秒数（默认 120 秒）后必须强制插入，绝不能让排队结果无限期滞留。插件热升级重载后，老主控会话即使没有重新打开也应自动恢复投递；worker 与子会话绝不会被误打断。
- 验收场景与真实宿主契约：
  1. 真实 Paseo 0.22.0 中 `handle.subscribe()` 只注册本地监听、不发服务端订阅 RPC（`@getpaseo/client/dist/index.js:83-90,564-572`，仅由 `agents.list({subscribe})` 喂送），故运行态必须由权威生命周期钩子 `agent.turn.before`/`agent.turn.after` 驱动；`handle.queue.subscribe` 与 `handle.timeline.subscribe` 才是真实服务端订阅（见 Dimension 0 核验）。
  2. 工具间隙到达且排队项超过宽限期 → 立即 interrupt 插入；无间隙时在 enqueuedAt + 等待秒数强制插入；turn.after 后立即停止投递。
  3. 热重载后老主控会话直接进入 turn.before（无 open.before refresh）→ 自动补登记并及时投递；补登记不依赖投递开关（登记/running/attach 是生命周期事实，投递仍由 enabled 门控），投递禁用期热重载后中途启用即时恢复、无需等待下一轮；background/parentAgentId 非空或 worker 标签的会话绝不被追踪或打断。
  4. 身份确认门控（派单 100-B G1-07）：attach 在同一连接上先发 queue.subscribe 后发 refresh，队列快照正常先于 refresh 应答到达；`verifiedRoot` 仅在 refresh 成功且确认非 worker/非子会话后置位，置位前强制超时路径（armForceTimer）与工具间隙路径（tryInterrupt）一律不得发出 promote("interrupt")。最坏时序对抗：refresh 挂起期间推送已超宽限期的 queued 快照并触发工具结束事件——worker/子会话 0 次 promote 且 refresh 返回后安全 untrack；真实根主控先暂缓、refresh 确认根身份后立即投递；settingsChanged 重算与订阅失败重连同样受门控（重连重置 verifiedRoot 重新验证）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/notification-delivery.test.mjs` :: `G1-00: turn.before/turn.after alone drive gap and 120s force insertion`
  - `tests/notification-delivery.test.mjs` :: `G1-00: a hot-reloaded controller entering turn.before without open.before is auto-registered`
  - `tests/notification-delivery.test.mjs` :: `G1-00: worker/sub-session turn.before is never tracked or interrupted`
  - `tests/notification-delivery.test.mjs` :: `after grace, delivery waits for a tool gap`
  - `tests/notification-delivery.test.mjs` :: `with no gap, force delivery fires at enqueuedAt + wait seconds`
  - `tests/notification-delivery.test.mjs` :: `G1-07: worker queue snapshot before refresh + tool gap never promotes (worst-case timing)`
  - `tests/notification-delivery.test.mjs` :: `G1-07: worker queue snapshot before refresh + expired force deadline never promotes`
  - `tests/notification-delivery.test.mjs` :: `G1-07: cross-host sub-session (parent label only) snapshot before refresh never promotes`
  - `tests/notification-delivery.test.mjs` :: `G1-07: true root defers delivery until refresh confirms identity, then delivers the past-due item`
  - `tests/notification-delivery.test.mjs` :: `G1-07: settingsChanged during pending refresh cannot force delivery before identity confirmation`
  - `tests/notification-delivery.test.mjs` :: `G1-07: re-attach after subscription failure re-gates delivery until refresh re-confirms identity`
  - `tests/notification-delivery.test.mjs` :: `G1-CHO-04: handle.refresh() returning null fails closed (never sets verifiedRoot or promotes on tool gap / force deadline)`
  - `tests/notification-delivery.test.mjs` :: `G1-CHO-04: handle.refresh() returning { agent: null } fails closed and recovers once a later refresh returns a valid root snapshot`
  - `tests/retirement-teardown-contract.test.mjs` :: `S7: onControllerHook 死代码清除（deps/三处 tap/仅测该钩子的测试）`
  - `tests/retirement-teardown-contract.test.mjs` :: `S7: child-notify-recovery 现时态注释清除（sanitize/delivery），保留过渡兼容过滤`
  - `tests/retirement-teardown-contract.test.mjs` :: `S1: verify-ui after() 移植 SW-01 有界收尾（5s 帽+SIGKILL+closeAllConnections+故障隔离）`

### REQ-02：中继断线恢复后补发丢失的子会话完成/报错通知
- 状态：`retired`
- 来源：历史提交与文档还原（OVERVIEW.md「中继恢复补发」段、CHANGELOG v0.6.3/v0.6.4/v0.6.5，待用户核对）；唯一 messageId 与重试根治为用户原始指令（派单 51-A G1-01/04/08，artifacts/goal-zero/r1-audit-G1.md）；绝不因纯 D 类或无等待历史父会话的纯 C 类误唤醒历史父会话为用户原始需求（2026-12-20 用户实机截图反馈，登记 R23，派单 76-A）。
- 原始需求：目标主机从中继断线恢复后，断线期间可能丢失的子会话完成/报错通知应被补发给本机父会话，使父会话不必手动排查就能拿到结果；closed（宿主重启/provider 重载）与 error 子会话的最后一轮结果也要补发并可续派恢复；反复抖动、在途恢复期间再次掉线、多台主机同毫秒断线都不能丢通知或重复打扰。绝不能因断线前已空闲/关闭、断线期间零活动的子会话（纯 D 类），或父会话早已关闭/无等待的纯 C 类残留订阅，在每次重连时误唤醒早已完工的历史父会话、触发假完成通知。
- 退役原因：Paseo 0.22.2 宿主已原生根治本需求针对的上游缺陷，插件补发不再必要，经派单 134-D 阶段 A/B 隔离实测证实后退役（仅推 dev，不发版）。
  - 上游根治机制：0.22.2 远程观察客户端新增 `client.subscribeConnectionStatus`，断线即向 watch surfaced `DAEMON_CONNECTION_LOST`（`@getpaseo/server` host-operations `remoteObservation`），上层 `runWatch` 保留 `wasActive` 按 1s→30s 退避重连并在恢复后 `refresh()` 对账，补发抖动期间错过的完成/报错；0.22.0 的「空闲 watch + 禁用重连 + 静默 disconnected」静默死亡已不存在。
  - 实测证据：阶段 A 报告 `artifacts/self-check-133/retire-134d/report-134d-phaseA.md`（真实 0.22.2 中继 DO + 父/子双 daemon + 可控 TCP 断线代理 + 真实 `subscribe_agent` 持久订阅，零插件）。13 场景全部符合预期：S-A/S-A-err/S-B/S-Pside 各恰 1 条通知；附加 S-A-idleSub（原始静默死亡形态：订阅时子 idle、断线时无挂起 RPC）亦恰 1 条；S-C1/S-C1-running 归档清理且 waitingOn 归零；S-C2/S-C2-parentArchived 纯 C 类 0 误唤醒；S-D 三轮抖动零活动 0 通知；S-closed 含最后回复且可续派；S-flap 恰 1 条无重复无丢失。阶段 B 补测 S-Prestart（P daemon 重启期间子完成，父恢复后恰 1 条）与 S-long（≥90s 长断线恰 1 条）均通过，合计 15 场景。
  - 红基线：同装置换 0.22.0 跑 S-A-idleSub 复现失聪（0 条通知 + 订阅残留 + 令牌冻结 + 父 waitingOn 卡 1），S-A（有挂起 RPC）仍 1 条，证明装置能抓到原始缺陷且判别两种形态（`artifacts/self-check-133/retire-134d/evidence-b0/`）。
  - S-C2-activeChild 行为差异（接受）：子断线时 running、断线期间被归档、恢复时父已 idle 无等待，宿主仍投递 1 条「was archived」。理由：若完全不断线，父会话等待期间子被归档本来就会收到同样一条通知；插件 C 门控跳过它，是因为断线期间等待数被临时清零而误判。宿主行为与不断线时一致，是一次性真实终态通知（非每次重连重复、非假完成），不算新问题。
  - bound_to_parent 副作用（退役理由之一）：插件「退订再重订」指令会把创建时的绑定订阅变成非绑定，改变订阅性质。`bound_to_parent` 只在子会话被转给别的父会话或解除父子关系时生效（agent-subscriptions `isDetachedFromParent`、sqlite-store），与断线、归档无关；宿主原生恢复不需要也不应改变订阅绑定性质。
  - 保留项：「及时投递」(REQ-01 / notification-delivery) 行为零变化；closed 子会话续派指导改由主控提示词第九节第 3 条一句承载（`send_agent_prompt` 续派恢复），并有提示词渲染测试锁定。
- 历史验收场景与测试绑定见 CHANGELOG v0.6.0–v0.7.1 及派单 51-A/65-A/76-A/89-A/134-A 记录；退役后移除 `server/child-notify-recovery.ts`、`tests/child-notify-recovery.test.mjs` 及三个设置项（`childNotifyRecoveryEnabled`/`childNotifyRecoveryMergeWindowSeconds`/`childNotifyRecoveryPollSeconds`），旧设置残留键由 schema 剥离、加载与保存不报错且其余设置不丢（`tests/settings.test.mjs` 134-D 用例锁定）。

### REQ-03：跨主机选址项目优先、杂项兜底、严禁系统/临时目录
- 状态：`active`
- 来源：历史提交与文档还原（OVERVIEW.md「选址工具」段、shared/prompt.ts 第二节，待用户核对）。
- 原始需求：主控派单选址时应先完整核查目标主机全部已登记项目（含空项目）与活跃工作区，优先匹配业务项目；无合适项目时用配置的「杂项」兜底目录；绝不在系统目录或临时目录自建项目；查询有总时间预算，链路慢时返回预算内部分结果并明示不完整。
- 验收场景与真实宿主契约：
  1. `list_target_projects` 完整分页列出目标主机全部已登记项目（含空项目）与活跃工作区，排除 internal/archiving；远端客户端用后恰好一次释放。
  2. 配置兜底目录优先并按目标主机路径风格归一化匹配；无配置兜底时按已登记「杂项」项目名/路径尾匹配；查询超预算返回部分结果与 warning，signal 取消立即停翻页。
  3. **获取后取消角落恰好一次释放（CHO-R1，派单 140-B）**：abort 落在 `resolveTargetHost` 已获取远端客户端之后的微任务窗（连接刚建立即取消）时，取消检查必须位于释放保护的 try 块内，连接恰好释放一次、取消文案不变为普通失败、取消后零项目/分页请求；与 `remote-archive-tools.ts` `runArchiveCall` 的内层 try/finally 对称（同角落时序测试锁定）。
  4. **功能字段原样（CHO01，派单 144-M）**：`list_target_projects` 成功 payload 的 `rootPath`、`cwd`、`workspaceId`/`projectId`、`serverId`/`hostLabel` 等功能字段是主控定位工作区的依据，不经过诊断脱敏；即使路径含空格、撇号或绝对路径也原样返回，结构化与文本 JSON 一致。
- 验证级别：`auto`
- 自动化验证：
  - `tests/target-projects-tool.test.mjs` :: `self query lists all registered projects including empty ones`
  - `tests/target-projects-tool.test.mjs` :: `configured controller fallback wins and matches registered project with normalized path`
  - `tests/target-projects-tool.test.mjs` :: `without configured fallback, registered misc project is matched by custom name`
  - `tests/list-target-projects-deadline.test.mjs` :: `a workspace listing that stalls between pages returns the pages already collected`
  - `tests/fix140b-cho.test.mjs` :: `CHO-R1: cancellation landing right after the remote client is acquired still releases it exactly once`
  - `tests/fix140b-cho.test.mjs` :: `CHO-R1 symmetry: the archive tool releases exactly once for the same post-acquisition cancel corner`
  - `tests/cho01-redaction-adoption.test.mjs` :: `CHO01: functional fields rootPath, cwd, workspace/session ids and status codes stay verbatim at tool exits`

### REQ-04：协作提示词同步到 daemon 配置（备份、幂等、损坏 fail-closed、脱敏）
- 状态：`active`
- 来源：历史提交与文档还原（scripts/sync-collaboration-prompt.mjs 顶部说明，待用户核对）；损坏脱敏为用户原始指令（派单 51-A G1-11）。
- 原始需求：把 agent-evolver 的协作提示词同步进 Paseo daemon 的 appendSystemPrompt，同步前备份原配置、重复运行幂等、配置损坏时停止且不写坏文件，错误信息不回显配置内容片段。
- 验收场景与真实宿主契约：
  1. 首次更新创建 .bak 备份并保留其他字段；二次运行幂等不重复备份；dry-run 不改文件。
  2. 配置根非 JSON 对象或非法 JSON → 拒绝且不写任何文件，错误消息含文件路径但不含配置内容/凭据片段。
- 验证级别：`auto`
- 自动化验证：
  - `tests/sync-collaboration.test.mjs` :: `first update creates backup and keeps other fields`
  - `tests/sync-collaboration.test.mjs` :: `second run is idempotent and does not create extra backup`
  - `tests/sync-collaboration.test.mjs` :: `G1-11: a corrupt (non-JSON) config is rejected with a sanitized message`

### REQ-05：仅向用户交互根会话注入主控调度规则，排除后台与 worker/子会话
- 状态：`active`
- 来源：历史提交与文档还原（shared/prompt.ts、OVERVIEW.md「注入」段，待用户核对）。
- 原始需求：插件只给主控所在主机上的用户交互根会话注入跨主机统筹调度规则与本机环境/路径映射配置，自动排除后台会话、worker 与子会话，避免污染执行会话。
- 验收场景与真实宿主契约：
  1. enabled=false / background=true / purpose 非 interactive / orchestrator.role 或 dsh-orchestrator.role=worker / parent-agent-id 非空 → 不注入。
  2. 交互根会话注入完整十节核心规则与环境块；无 list_target_projects 工具时会话改用内置查询路径而非指示调用不可用工具。
- 验证级别：`auto`
- 自动化验证：
  - `tests/injection-filter.test.mjs` :: `background=true does not inject`
  - `tests/injection-filter.test.mjs` :: `orchestrator.role=worker does not inject`
  - `tests/injection-filter.test.mjs` :: `paseo.parent-agent-id non-empty does not inject`
  - `tests/prompt-render.test.mjs` :: `prompt contains all ten sections and role boundary`

### REQ-06：设置单一 schema 校验、保存即时生效
- 状态：`active`
- 来源：历史提交与文档还原（shared/settings.ts、OVERVIEW.md 设置段，待用户核对）。
- 原始需求：插件设置由唯一 schema 校验，非法值给出友好错误，保存后无需重启即时生效（含投递等待秒数变更立即重算强制 deadline）。
- 验收场景与真实宿主契约：
  1. 非法/越界/重复 serverId 等被 schema 拒绝并映射回原始行索引；空行过滤不误判。
  2. 投递开关 off→on 立即按最新等待秒数重算 deadline，已过期立即强制插入（含热重载后投递禁用期登记的主控会话，中途启用无需等待下一轮）；禁用立即清除 pending 定时器。
  3. 真实浏览器忠实 PageLayout 壳体内：越界等待秒数/重复 serverId 点击保存 → 行级错误文案映射回原始行且像素高度>0、保存行提示未保存原因、数据不落盘；保存中按钮 aria-disabled 可断言；投递开关 off→on 真实点击保存即时生效；增删目标主机行真实点击无塌陷（空白行保存被过滤、revision 水合后离开草稿）。
  4. 退役兼容（派单 134-D）：已持久化旧设置残留退役补发三键（childNotifyRecoveryEnabled/childNotifyRecoveryMergeWindowSeconds/childNotifyRecoveryPollSeconds）时，schema 剥离、插件加载与保存均不报错、其余设置值不丢；设置页不再显示补发三行（及时投递设置保留）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/settings.test.mjs` :: `settings reject invalid values`
  - `tests/settings.test.mjs` :: `validateCrossHostSettingsDraft rejects duplicate serverId`
  - `tests/notification-delivery.test.mjs` :: `settingsChanged: off→on recomputes the deadline and forces delivery when already past due`
  - `tests/notification-delivery.test.mjs` :: `R2-G1-02: hot-reload with delivery off still registers at turn.before`
  - `tests/ui-browser/verify-ui.mjs` :: `out-of-range wait seconds map a visible row-level error back to the original row`
  - `tests/ui-browser/verify-ui.mjs` :: `duplicate serverId errors map to the second host row and block saving`
  - `tests/ui-browser/verify-ui.mjs` :: `delivery switch off→on real click saves and takes effect immediately`
  - `tests/ui-browser/verify-ui.mjs` :: `save button disabled state is assertable via aria-disabled while saving`
  - `tests/ui-browser/verify-ui.mjs` :: `add and remove target host rows with real clicks keeps layout intact`
  - `tests/settings.test.mjs` :: `134-D: settings schema no longer carries the three relay-recovery keys`
  - `tests/settings.test.mjs` :: `134-D: legacy persisted settings with residual recovery keys load and save cleanly, keep other values, strip the recovery keys`
  - `tests/ui-browser/verify-ui.mjs` :: `134-D: retired relay-recovery settings rows are absent while delivery rows remain`
  - `tests/ui-browser/verify-ui.mjs` :: `G1-CHO-05: deleting an invalid target host row clears its error and leaves the remaining valid row with zero alerts`
  - `tests/ui-browser/verify-ui.mjs` :: `G1-CHO-05: deleting an invalid path mapping row clears its error and leaves the remaining valid row with zero alerts`
  - `tests/ui-browser/verify-ui.mjs` :: `G1-CHO-05: reset() returning false shows conflict error toast and true shows success toast`

### REQ-07：原生跨主机软归档会话与工作区（按 serverId，淘汰后台延时自归档绕路）
- 状态：`active`
- 来源：用户原始需求（2026-12-20 交接 `tmp/host-capabilities-20261220/handoff-remote-archive-to-plugin-session.md`：在插件层补齐按 serverId 远端归档能力，淘汰「后台延时自杀」绕路）与派单 106-B（`paseo-island/dispatch-106b-r35-cho-remote-archive.md`）；根因为 2026-12-20 家-pc 实测双重必败（受限沙箱拦截命名管道报 connect EPERM + 父 pwsh 退出强杀后台子进程）。
- 原始需求：跨主机主控应能按 serverId 原生软归档远端主机上的执行会话与本任务新建的专属工作区（仅软删除、绝不硬删，历史记录保留）；归档工作区前必须实时核查活跃会话数为 0，绝不强删有未提交改动的 worktree；淘汰让远端执行会话通过 Start-Process 后台延时脚本自归档的脆弱绕路，并同步更新主控提示词契约（挂载时优先原生工具、禁用时平滑降级、绝不指引未挂载工具）。
- 验收场景与真实宿主契约：
  1. SDK 公开契约（Paseo 0.22.2→0.22.3 接口逐字节相同，已按 node_modules 0.22.3 类型核实）：`context.paseo.hosts.client(serverId): Promise<PaseoApi>`；`agents.ref(agentId).refresh(): Promise<PaseoAgentRefetchResult | null>` 与 `agents.ref(agentId).archive(): Promise<{ archivedAt: string }>`（服务端自动取消在途回合）；`agents.list({ filter: { workspaceId, includeArchived: false, includeBackground: true }, page: { limit: 200, cursor } })`；`workspaces.ref(workspaceId).refresh(): Promise<PaseoWorkspace | null>` 与 `workspaces.archive(workspaceId, { force }): Promise<PaseoWorkspaceArchiveResult>`（archivedAt/error/warnings）。`cancelAgent` 仅在底层 DaemonClientCore、不在公开 PaseoApi，插件绝不绕公开 SDK 调用。
  2. `archive_remote_agent`：禁止自归档主控自身（isSelf 且 agentId 等于调用方，fail-closed 且先于任何目标请求）；refresh 返回 null 报清晰中文错误；archivedAt 非空幂等返回 alreadyArchived；running/initializing 默认拒绝并提示 allowRunning: true，显式放行后归档并回报 previousStatus；成功返回 ok/archivedAt/serverId/hostLabel/agentId。
  3. `archive_remote_workspace`：先全分页遍历活跃会话（游标判重、页上限 1000、共享 deadline），任何分页截断/重复游标/超时/请求报错一律 fail-closed 放弃归档；活跃数 > 0 强制拒绝并附 id/title/status 清单，force 任何取值均不可绕过；refresh 返回 null 或已归档清晰回报；archive 返回 archivedAt === null 时 isError 并附经脱敏的完整结构化 warnings/error（派单 109-B F1，144-M CHO01 统一规则：文本与 structuredContent 双出口均经 sanitizeErrorText/sanitizeArchiveWarning——全部绝对路径/邮箱/凭据先经共享模块脱敏后限长，占位符 `[路径已隐藏]`/`<REDACTED_EMAIL>`/`<REDACTED>`，截断标记 `…` 计入上限严格 ≤200，绝不回显原始路径/凭据/邮箱；code/plugin/数值/布尔等非敏感结构字段完整保留），严禁擅自重试 force: true；force: true 仅在调用方显式传入时透传并回报 forced。
  4. 两工具默认单次整调用总预算 25_000ms（严格低于宿主 30s RPC 上限），接入 context.signal 取消即止，finally 释放 remoteApi（含迟到连接恰好一次释放）；主机未登记/离线清晰中文报错；错误文本与结构化 warnings/error 全出口经统一脱敏（sanitizeErrorText + sanitizeArchiveWarning 递归 params 字符串脱敏、有界深度 4 层防循环：更深值 `[truncated]`、环引用 `[circular]`；全部绝对路径含 POSIX/Windows/撇号/空格/`file:/`、邮箱、Bearer/URL 凭据/密钥键值/长令牌，先脱敏后限长严格 ≤200；归档失败/主机目录失败/未提交改动等可读原因保留）。
  5. 挂载与提示词：agent.open.before 按 capabilities.tools 与 disabledTools 独立判定三个工具可用性，只附加未被禁用的工具，并向 buildCrossHostPrompt 传三个 include 开关；挂载时第三节第 3/5 条优先指引原生工具，禁用时平滑降级为准确 CLI 说明、绝不指引未挂载工具；全部渲染禁止 Start-Process/后台延时自归档（简述 connect EPERM 与父 pwsh 强杀根因）；保留公开 SDK 尚未覆盖的 paseo stop（单独中断不归档）/paseo permit/paseo agent mode 准确说明，注明 --host 不接受 serverId、须外部直连或前台同步执行。
  6. `list_target_projects` 零回归：抽离共享模块后既有行为、45s 预算、预算内部分结果与 signal 语义不变（既有全部测试保持绿）。
  7. **诊断脱敏共享模块唯一权威（CHO01，派单 144-M）**：`server/sanitize.ts` 删除仓库自带路径/凭据/邮箱正则，改为委托舰队共享模块 `shared/private-text-redaction.ts`（`redactPrivateText`，mode `all`、`redactEmails:true`、`credentialPlaceholder:"<REDACTED>"`、`emailPlaceholder:"<REDACTED_EMAIL>"`、路径与 home 同占位 `[路径已隐藏]`、`maxLength:200`、`truncationMarker:"…"`）。`describeError`/`redactSecrets`/`redactEmails`/`sanitizeErrorText` 全部走共享全漏斗（先脱敏后截断，标记计入严格 ≤200，不再产出 201 字）；`sanitizeArchiveWarning` 的 message 与 params 递归字符串同漏斗，保留深度 4 与 `[truncated]`/`[circular]`，结构字段与功能字段透传；`notification-delivery` 的失败日志节流与 format 保持不变，仅其 `describeError` 输出变干净。归档失败、主机离线、有未提交改动等提示脱敏后仍保留原因；功能字段（rootPath/cwd/会话与工作区 ID/状态码）原样返回（REQ-03 场景 4 绑定锁定）。不改提示词、归档守卫与投递逻辑。
- 验证级别：`auto`
- 自动化验证：
  - `tests/remote-archive-agent.test.mjs` :: `self archive of an idle agent soft-archives and reports previousStatus`
  - `tests/remote-archive-agent.test.mjs` :: `remote archive uses the remote API and disposes it exactly once`
  - `tests/remote-archive-agent.test.mjs` :: `an already archived agent returns idempotently without calling archive again`
  - `tests/remote-archive-agent.test.mjs` :: `a running agent is refused by default and names allowRunning`
  - `tests/remote-archive-agent.test.mjs` :: `allowRunning true archives a running agent and reports previousStatus running`
  - `tests/remote-archive-agent.test.mjs` :: `self-archiving the calling controller is refused fail-closed`
  - `tests/remote-archive-agent.test.mjs` :: `a missing agent (refresh null) reports a clear Chinese error`
  - `tests/remote-archive-agent.test.mjs` :: `a stalled refresh is given up within the budget and the remote client is released`
  - `tests/remote-archive-agent.test.mjs` :: `cancellation during refresh returns at once and disposes the remote client once`
  - `tests/remote-archive-agent.test.mjs` :: `refresh and archive failures are sanitized before reaching the caller`
  - `tests/remote-archive-workspace.test.mjs` :: `zero active sessions archives locally with force false by default`
  - `tests/remote-archive-workspace.test.mjs` :: `force true cannot bypass the active-session refusal`
  - `tests/remote-archive-workspace.test.mjs` :: `an active session on the second page is still found and refused`
  - `tests/remote-archive-workspace.test.mjs` :: `a repeated cursor fails closed instead of archiving blind`
  - `tests/remote-archive-workspace.test.mjs` :: `a stalled page times out fail-closed within the budget`
  - `tests/remote-archive-workspace.test.mjs` :: `worktree warnings block the archive and are reported in full without a force retry`
  - `tests/remote-archive-workspace.test.mjs` :: `force true is passed through explicitly when the caller opts in`
  - `tests/remote-archive-workspace.test.mjs` :: `an already archived workspace is reported idempotently`
  - `tests/remote-archive-workspace.test.mjs` :: `an archive error string is sanitized in BOTH the text and the structured result`
  - `tests/remote-archive-workspace.test.mjs` :: `blocking warnings are sanitized in structuredContent while structure fields stay intact`
  - `tests/remote-archive-workspace.test.mjs` :: `a cyclic params object never crashes the sanitizer or the tool exit`
  - `tests/target-host-client.test.mjs` :: `resolveTargetHost opens the remote client once and release disposes it exactly once`
  - `tests/target-host-client.test.mjs` :: `G1-CHO-03: release swallows remoteApi.dispose() rejection and stays idempotent`
  - `tests/remote-archive-agent.test.mjs` :: `G1-CHO-03: a remote dispose() rejection never overwrites a successful agent archive result`
  - `tests/remote-archive-workspace.test.mjs` :: `G1-CHO-03: a remote dispose() rejection never overwrites a successful workspace archive result`
  - `tests/target-projects-tool.test.mjs` :: `G1-CHO-03: a remote dispose() rejection never escapes list_target_projects after a successful query`
  - `tests/target-host-client.test.mjs` :: `sanitizeErrorText redacts emails, Bearer, URL credentials, key=value secrets and long tokens`
  - `tests/remote-archive-prompt.test.mjs` :: `default rules prefer the native remote archive tools in sections three and five`
  - `tests/remote-archive-prompt.test.mjs` :: `disabling both archive tools degrades to the CLI wording without naming them`
  - `tests/remote-archive-prompt.test.mjs` :: `every rendering forbids Start-Process delayed self-archiving with the root cause`
  - `tests/server-hook.test.mjs` :: `W5: disabledTools blocks each remote archive tool independently`
  - `tests/cho01-redaction-adoption.test.mjs` :: `CHO01: describeError and redactSecrets redact Windows and POSIX absolute paths, credentials and emails`
  - `tests/cho01-redaction-adoption.test.mjs` :: `CHO01: sanitizeErrorText and sanitizeArchiveWarning redact every string while keeping CHO placeholders and structure`
  - `tests/cho01-redaction-adoption.test.mjs` :: `CHO01: truncation counts the … marker inside 200 chars and boundary secrets never leak`
  - `tests/cho01-redaction-adoption.test.mjs` :: `CHO01: cage/Linux POSIX path forms are complete across all four sanitizer exports`
  - `tests/cho01-redaction-adoption.test.mjs` :: `CHO01: real tool exits keep host-offline, archive-failure and uncommitted-changes reasons while redacting POSIX paths`

### REQ-08：DSH 默认 DeepSeek、AI 只选推理等级；Antigravity 降级硬性锁定 Gemini Neon（派单 141 / R51，派单 166 修订）
> **2026-12-23 派单 166 乙（cross-host-orchestrator 仅提示词）**：本条由「固定 DeepSeek、返工只提等级、最高档仍不达标汇报或评估 Antigravity」修订为「DSH 默认 DeepSeek，AI 默认只选推理等级；唯一例外是第四节第 3 条难题升级与用户当次明确指定其他模型」。难题升级链、千问容错、派单与登记表记录见新增 REQ-09；共用推理分级文字 `DSH_SCHEDULING_THINKING_TIERS` 与固定 SHA-256 `ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e` 不变。第 3、5、6 节与 Antigravity 锁定同步，未改运行时、未改 dsh-orchestrator。
> **2026-12-23 派单 154-A（F-154A-01/F-154A-02）**：两仓唯一共用的推理分级文字是 dsh `shared/settings.ts` 的 `SCHEDULING_THINKING_TIERS`，CHO `shared/prompt.ts` 的 `DSH_SCHEDULING_THINKING_TIERS` 与之逐字相同并渲染进核心规则/完整提示词/缺省工具变体；两仓测试对实际导出常量与实际渲染出的分级文字计算同一固定 SHA-256 `ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e` 并比对，不得只比测试自抄副本。「必须显式传 `thinkingOptionId`，不得省略或传 `auto`」独立成句且仅适用于 CHO 的 `create_agent` 派单；「通过 dsh_dispatch 派发时省略则默认 high。」只属于 dsh 派发入口。全部 CHO 渲染不含旧「省略时默认 high」。dsh 提示词第 6、7 条同步限定本机约束；同机共注入跨主机主控规则时，用 `create_agent` 派往其他主机的会话及其推理等级、全部耗尽后的降级按跨主机主控规则执行。本轮只改提示词、常量、注释、需求档案与测试，不改运行时。
> **2026-12-23 派单 143-B（CHO02/CHO03/CHO04）**：CHO02 主控调度 DSH 必须按目标主机该模型实时声明显式传 `thinkingOptionId`，不得省略或传 `auto`，拿不准传 `high`，模型未声明该档时取实时目录最接近的已声明档；不再出现“省略时默认 high”。CHO03 “取最新 DeepSeek”规则与 dsh `shared/suppliers.ts:12-54` `compareDeepSeekModelNames` 完全一致（本仓 `tests/deepseek-order.test.mjs` 参考实现与 dsh 只读真实实现用共同样例逐对核对，含 `pro-1017`/`flash-1214`、`v4.10`/`v4.9`、前导零、`notdeepseek` 边界）。CHO04 在本仓 `CHANGELOG.md` 补 R51 条目并校正 `OVERVIEW.md` 改动清单与提交状态。
- 状态：`active`
- 来源：用户原始要求（派单 141，R51，2026-12-22）：跨主机协同插件（CHO）与 DSH 智能调度插件（dsh）调度 DSH 时统一使用 DeepSeek；推理等级由 AI 根据任务自行决定；AI 不再自行选择模型。用户追加要求：DSH 不可用时仍保留降级 Antigravity，但不再使用混合模型 `Orchestrator (Neon)`（`gemini-pro-orchestrator-neon`），改为硬性锁定标准 Neon 模型 `Gemini Neon`（模型 ID：`gemini-4-neon`）。主控已在 cage 与公司-pc 实时核实目标模型声明 `thinkingOptionIds: ["low","medium","high","xhigh"]`、`defaultThinkingOptionId: "high"`。本仓仅修改主控提示词 `shared/prompt.ts` 及其渲染/注入断言。
- 原始需求：CHO 主控在提示词中调度 DSH 时，默认使用目标主机实时模型目录里的 DeepSeek 模型（有多个时取最新版本），AI 默认只根据任务复杂度选择推理等级，不自由选择模型；提示词分级口径与 dsh 仓库一致；唯一例外是第四节第 3 条的难题升级（允许改用最新 qwen max，详见 REQ-09）与用户当次明确指定其他模型。DSH 不可用、无可用 DeepSeek 或升级所用千问不可用/全部供应商失败/返工两轮仍不达标时，按既有触发条件降级 Antigravity，硬性锁定标准 Neon 模型 `Gemini Neon`（模型 ID：`gemini-4-neon`），严禁自行改选其他 Antigravity 模型（含混合/编排器类等其他 Neon 变体），并按该模型实际声明的 `thinkingOptions` 以与 DSH 相同的任务复杂度原则选档。
- 验收场景与真实宿主契约：
  1. 第三节默认 DSH 使用目标主机实时目录 `dsh-managed` 条目中的 DeepSeek 系列（唯一例外是第四节第 3 条难题升级与用户当次指定其他模型；默认仍不得自由选模型）：多个版本按确定规则取最新，与 dsh `shared/suppliers.ts` 的 `compareDeepSeekModelNames` 比较器一致：取整个模型名、大小写不敏感，连续数字段/连续非数字段交替分词逐段比较；数字段去前导零后按数值（数值大者优先，前导零不改变数值），非数字段按字典序（变体文本段先于尾部数字决胜），段序列更长者更大，全部相同后用原始文本确定性决胜；整体降序取最大，结果与目录顺序无关；只认独立 deepseek 族标识，不误报 `notdeepseek`，不得写死带日期的模型名，不凭记忆猜模型；`thinkingOptionId` 必须来自该 DeepSeek 条目实际声明的 `thinkingOptions`，并在 `create_agent` 时显式传入，不得省略或传 `auto`（本插件创建的 dsh-managed 是手动会话，省略/auto 会落到该模型最高档而非 high；模型未声明该档时取实时目录中最接近的已声明档），拿不准传 `high`；AI 默认只决定推理等级，不自行选择或改选模型；仅第四节第 3 条难题升级可改用实时目录最新 qwen max（REQ-09），用户当次明确指定其他模型时按其指定执行。
  2. 两仓唯一共用的推理分级文字为 dsh `shared/settings.ts` 的 `SCHEDULING_THINKING_TIERS`（CHO `DSH_SCHEDULING_THINKING_TIERS` 与之逐字相同），并渲染进核心规则/完整提示词/缺省工具变体：范围明确的只读检索、机械修改用 low 或 high；方案已定的实现、写测、常规排障用 high；根因不明的疑难、并发与状态机、架构决策、高风险评审用 max；拿不准用 high；模型未声明想要的档位时取最接近的已声明档。两仓测试分别对实际导出常量与实际渲染出的分级文字计算同一固定 SHA-256 `ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e` 并比对，不得只比较测试内自抄副本。「逐字一致」只修饰该共用分级文字；「必须显式传 `thinkingOptionId`，不得省略或传 `auto`」为独立句子，只适用于本插件 `create_agent` 手动会话派单。`dsh_dispatch` 派发省略默认 high 只属于 dsh 调度入口；dsh 返工描述只拼共用分级文字并保留「省略则沿用原任务等级」。全部 CHO 渲染不得出现「省略时默认 high」；F-154A-02 的跨主机共注入边界见 dsh REQ-13 与两仓提示词测试。
  3. 第四节供应商容错第 1、2 条仍只针对供应商故障：DeepSeek 同一模型换其他可用供应商（本机原地切换、远程新建同模型会话读交接说明续做）；该 DeepSeek 模型全部供应商 403/熔断/不可用时不再尝试 DSH 池内其他模型，按规则降级 Antigravity；DeepSeek 因供应商耗尽/403/熔断不可用不是升级千问的理由。升级到千问后的供应商故障先换其他供应商的同一千问型号、全部失败转 Gemini Neon，见 REQ-09。降级目标硬性锁定标准 `Gemini Neon`（`gemini-4-neon`），见第 6–8 条，停止汇报规则保留；网络类瞬时错误仍先原会话重试一次，本地 `update_agent`/CLI `paseo agent update` 不能远程切换模型的工具契约保留。
  4. 返工先提推理等级：DeepSeek 未到最高档只提高 `thinkingOptionId`（不再声称返工永不更换 DSH 模型）；DeepSeek 最高档连续两轮仍没完成主体后的止损、归档重建、细化派单与最新 qwen max 升级链见 REQ-09 与第四节第 3 条；旧“已是最高档仍不达标→汇报或评估切 Antigravity”“返工升级只提高推理等级，不更换 DSH 模型”“升级到更强 DSH 模型/DSH 最强档位”“换模型升级”等表述不再出现。
  5. 第五节执行器策略同步为优先 DSH 按第三节默认用实时目录最新 DeepSeek 并按统一推理等级口径选档，难题仅按第四节第 3 条升级最新 qwen max；无可用 DeepSeek、其全部供应商不可用或升级所用千问不可用/全部失败/返工两轮不达标时改备选 Antigravity（递归硬性锁定标准 `antigravity/gemini-4-neon`（`Gemini Neon`），仅按其实际声明 `thinkingOptions` 选档，为空不传）；第六节派单写明执行器、实际模型与推理等级，常规理由只解释为什么选该等级，不写模型自选、更强/更快或擅长项理由；按第四节第 3 条升级或用户当次指定模型时写明实际模型/档位、来源原会话及换模型原因，任务结束时在登记表补结果（是否完成、返工轮数）；执行会话登记表同步记录推理等级。
  6. Antigravity 降级硬性锁定 `Gemini Neon`（模型 ID `gemini-4-neon`，provider 串 `antigravity/gemini-4-neon`），第三节第 2 条、第四节第 2 条、第五节第 5 条全部同步且互相一致；保留 DSH 不可用/无可用 DeepSeek/DeepSeek 全供应商耗尽时降级 Antigravity 的机制，以及难题升级后千问不可用/全部供应商失败/返工两轮不达标时按第四节第 3 条转 Gemini Neon（REQ-09）；与当前主控会话使用什么执行器或模型无关、不读取主控当前模型跟随切换；严禁自行改选、降级、升级或按任务难度/性价比挑选其他任何 Antigravity 模型（包括混合/编排器类等其他 Neon 变体）。全部渲染路径（核心规则、完整提示词、缺省工具变体）与各 controller provider 的实际注入规则均不出现旧混合模型 `gemini-pro-orchestrator-neon` / `Orchestrator (Neon)`。
  7. 调用契约：`create_agent` 的 `provider` 固定传 `antigravity/gemini-4-neon`，一律显式设置 `modeId: "full-access"`；降级前须核实目标主机 `paseo provider models antigravity --json`（本机可用 `list_models`）包含 `gemini-4-neon`；若目标主机不存在该模型，或该模型额度耗尽/需人工验证/不可用，立即停止并向用户说明（已试执行器/模型/供应商与报错、进度与交接路径、恢复或用户指定替代模型后的续做方式），由用户指定替代模型，不得自行更换模型。
  8. Antigravity 推理等级：`thinkingOptionId` 必须从目标主机 `Gemini Neon` 实时实际声明的 `thinkingOptions` 中按与 DSH 调度相同的任务复杂度原则选取（已核实实际声明含 `low`/`medium`/`high`/`xhigh`，默认 `high`）：范围明确的只读/检索/机械修改用 `low`/`medium`/`high`（按任务复杂度与确定性选择）；常规实现/写测/排障用 `high`；根因未明的疑难排障/并发状态机/架构决策/高风险评审用 `xhigh`；拿不准用 `high`；若该模型 `thinkingOptions` 为空则不传；实际声明与示例不同时以实时目录实际声明为准且只选已声明档位，不传未声明档位。
- 验证级别：`auto`
- 自动化验证：
  - `tests/prompt-render.test.mjs` :: `R51: actual rendered tier wording matches the fixed cross-repo SHA-256`
  - `tests/prompt-render.test.mjs` :: `R51: explicit thinkingOptionId rule is scoped to create_agent dispatch and never claims omission yields high`
  - `tests/prompt-render.test.mjs` :: `R51/166: section three defaults DSH to the live DeepSeek model, lets AI decide only the reasoning level, and names the only two exceptions`
  - `tests/prompt-render.test.mjs` :: `R51/166: section four fails over only among suppliers of the same DSH model; rework raises reasoning first and then escalates`
  - `tests/prompt-render.test.mjs` :: `R51/166: sections five and six propagate default DeepSeek, the escalation chain, model-switch record and dispatch rationale`
  - `tests/deepseek-order.test.mjs` :: `CHO02 提示词：显式传实时声明的 thinkingOptionId、禁止省略或 auto、拿不准 high；旧省略默认 high 措辞已清除`
  - `tests/deepseek-order.test.mjs` :: `CHO03 提示词文本：规则明确大小写不敏感自然分段、数字按数值、非数字按字典序、降序取最大、变体文本段先于尾部数字`
  - `tests/deepseek-order.test.mjs` :: `CHO03 共同样例：pro-1017 > flash-1214（变体文本段先于尾部数字决胜）`
  - `tests/deepseek-order.test.mjs` :: `CHO03 共同样例：v4.10 > v4.9（连续数字按数值而非字典序）`
  - `tests/deepseek-order.test.mjs` :: `CHO03 共同样例：前导零按数值相等，仅规范化后相同才由原始文本确定性决胜`
  - `tests/deepseek-order.test.mjs` :: `CHO03 共同样例：尾部日期/构建号 -1214 > -1017；大小写不敏感但确定性不依赖目录顺序`
  - `tests/deepseek-order.test.mjs` :: `CHO03 比较器对任意字符串构成确定性全序（空串/纯数字/前缀/大小写/长尾）`
  - `tests/deepseek-order.test.mjs` :: `CHO03 边界：DeepSeek 族判定不误报 notdeepseek，允许版本/路径/供应商前缀与大小写`
  - `tests/prompt-render.test.mjs` :: `fallback executor is builtin antigravity, not a legacy forms variant`
  - `tests/prompt-render.test.mjs` :: `R51: every rendering locks standard Gemini Neon (gemini-4-neon) and never mentions the retired hybrid model`
  - `tests/prompt-render.test.mjs` :: `R51: section three hard-locks standard Gemini Neon and grades reasoning from actually declared thinkingOptions`
  - `tests/prompt-render.test.mjs` :: `R51: section four fallback switches to standard Gemini Neon and stops for the user when unavailable`
  - `tests/prompt-render.test.mjs` :: `R51: section five propagates standard Gemini Neon and declared-thinkingOptions grading to every derived subagent layer`
  - `tests/server-hook.test.mjs` :: `R8-V2: every controller provider injects the identical fixed Neon lock without a session context block`
  - `tests/server-hook.test.mjs` :: `R8-V2: a legacy fixture without agentId injects the fixed Neon lock without a session context block`
  - `tests/server-hook.test.mjs` :: `R8-V2: a whitespace agentId injects the fixed Neon lock without a session context block`

### REQ-09：DSH 难题升级链——最高档连续两轮未完成主体后归档重建并细化派单，可升级最新 qwen max，仍不行转标准 Gemini Neon（派单 166 乙）
- 状态：`active`
- 来源：用户已同意规则（2026-12-23，派单 166 `artifacts/self-check-133/dispatch-166-model-escalation.md`）：日常任务默认实时目录最新 DeepSeek、AI 只选推理等级；高难度任务在 DeepSeek 最高档连续两轮没有完成主体时换新会话、细化派单，允许改用 qwen4-max；qwen4-max 也不行再用 Antigravity 标准 Gemini Neon；每次换模型记录原因和结果供以后评估默认模型；用户当次指定模型仍最优先；GLM 不进入升级链（glm-5.4 常把工具参数写坏而中断回合）。本仓仅改主控提示词 `shared/prompt.ts`，不涉及 dsh-orchestrator 程序约束，也不声称程序会强制或自动升级。
- 原始需求：跨主机主控的提示词规则须把「DSH 默认实时目录最新 DeepSeek、AI 默认只选推理等级」与难题升级链统一起来：DeepSeek 未到最高档先提高推理等级；最高档连续两轮仍没完成主体（不是任意返工两轮）时，主控先检查派单是否过大、设计是否不够细，写交接，先归档旧会话再建新会话、细化派单，新会话可改用目标主机实时目录中最新的 qwen max；千问返工两轮仍不达标或不可用，再转 `antigravity/gemini-4-neon`（标准 Gemini Neon）；再不行向用户汇报，不再升级第三个 DSH 模型。供应商容错仍只针对供应商故障，DeepSeek 因供应商耗尽/403/熔断不可用不是升级千问的理由；升级到千问后遇供应商故障，先换其他供应商的同一千问型号，全部供应商失败转 Gemini Neon。派单记录须写明换模型原因、目标实际模型/档位、来源原会话等，任务结束时在登记表补结果（是否完成、返工轮数）。与 dsh 共用的推理分级文字逐字不变，提示词总长度不得明显增加。
- 验收场景与真实宿主契约：
  1. **默认与模型选择边界**：第三节第 1 条明确 DSH 默认使用目标主机实时目录中的 DeepSeek 模型（多版本取最新；比较器与 `thinkingOptions` 显式传档契约保留），AI 默认只决定推理等级、不自行选择或改选模型；唯一例外是第四节第 3 条难题升级与用户当次明确指定其他模型（按指定执行）。调用契约默认只从实时条目选 DeepSeek 系列，仅第四节第 3 条难题升级可改用 qwen max；不再出现「DSH 固定 DeepSeek」「固定使用目标主机实时目录中的 DeepSeek」「返工不更换 DSH 模型」「不更换 DSH 模型」「返工升级只提高推理等级」「已是最高档仍不达标→汇报或评估切 Antigravity」「升级到更强 DSH 模型」「DSH 最强档位」「换模型升级」等过时或相反表述；不恢复 AI 自由选模型，GLM 不进入升级链且提示词不推荐任何 GLM 型号。
  2. **触发与止损顺序**：第四节第 3 条先要求「DeepSeek 未到最高档先提高推理等级（提高 `thinkingOptionId`）」；仅「DeepSeek 最高档连续两轮仍没完成主体」触发难题升级，主控先检查派单是否过大、设计是否不够细，写交接，**先归档旧会话再建新会话**，细化派单；随后新会话才可改用目标主机实时目录最新的 qwen max。该条为分点列的提示词规则，顺序可由渲染文本下标核对；不残留「同一执行会话连续返工 2 轮」的旧触发或最高档仍硬磨、只汇报或直接评估 Antigravity 的旧路径。
  3. **归档顺序同步**：第三节第 5 条「被替换的会话」明确把第四节第 3 条难题升级列为例外：须先归档旧会话再建新会话；其他被替换场景（换供应商、提推理等级、用户当次指定其他模型、上下文接近上限等）仍保留「确认新会话已读到交接说明并开始续做后，立即归档旧会话」。第三节第 3 条新建会话的不可复用触发条件同步包含「按第四节第 3 条难题升级」。
  4. **qwen max 型号识别**：提示词要求在目标主机执行 `paseo provider models dsh-managed --json` 实时核实实际条目；只认独立片段 `qwen<版本>-max`，允许供应商/路径前缀与日期后缀，大小写不敏感；不误认 `qwen-plus`、`notqwen4-max`、`qwen4-maxi`；多个版本按与 DeepSeek 同一比较器取最新，不写死带日期的 qwen 名称；不把 GLM 或其他 DSH 型号当升级候选。此为提示词语义约定，不是本插件程序强制校验。
  5. **qwen 调用契约**：升级新会话的 `provider` 传 `dsh-managed/["<供应商>","<模型名>"]`，`thinkingOptionId` 只从该模型实际声明的 `thinkingOptions` 中选并显式传入，与 DeepSeek 契约相同（`modeId` 省略、`settings.features: { auto_accept: true }` 等沿用第三节第 1、4 条）；提示词用「可改用」表述，不声称程序强制、自动升级或必须改用 qwen。
  6. **千问失败与 Antigravity**：千问一旦选用即钉定同一型号（返工仍钉定同型号）；千问返工两轮仍不达标或不可用（实时目录无此型号、全部供应商失败），按第四节第 2 条转 `antigravity/gemini-4-neon`（标准 Neon，仍硬锁只允许该模型）；仍不行按第 2 条向用户汇报；不再升级第三个 DSH 模型。第三节第 2 条触发条件、第四节第 2 条触发条件、第五节第 5 条各层子 agent 策略全部同步千问不可用/全部供应商失败/返工两轮不达标路径。
  7. **供应商容错仍只针对供应商故障**：第四节第 1 条标题限定仅指供应商故障；DeepSeek 全部供应商耗尽/403/熔断不可用时仍只按既有规则换同一 DeepSeek 模型的其他供应商、全失败降级 Antigravity Gemini Neon 或按用户指定，不进入千问升级；第四节第 3 条明确「供应商故障不触发本升级，仍按第 1、2 条」。升级到千问后若遇供应商故障：先换其他供应商的同一千问型号（原会话返工仍钉定同型号），全部供应商失败转标准 Gemini Neon，不再换其他 DSH 模型。
  8. **第五节与第六节同步及记录**：第五节第 5 条各层派生出的子 agent 遵循同样的执行器选型、降级与难题升级原则：默认用实时目录最新 DeepSeek 按统一推理等级口径选档，难题仅按第四节第 3 条升级最新 qwen max；无可用 DeepSeek、其全部供应商不可用，或升级所用千问不可用/全部失败/返工两轮不达标时改备选 Antigravity 并仍硬锁 `antigravity/gemini-4-neon`（`Gemini Neon`）。第六节第 1 条派单写明执行器、模型、推理等级，常规理由只解释为什么选该等级、不写模型自选/更强更快/擅长项理由；按第四节第 3 条难题升级或用户当次指定其他模型时写明实际模型/档位、来源原会话及换模型原因。第六节第 2 条登记表记录换模型原因，并在任务结束时补结果：是否完成、返工轮数，供以后评估默认模型。
  9. **共用分级文字哈希不变**：导出常量 `DSH_SCHEDULING_THINKING_TIERS` 与全部渲染出的分级文字仍逐字相同，SHA-256 保持 `ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e`；本轮不改该常量文字。
  10. **总长度不显著增加**：以改动前基线 `ORCHESTRATOR_CORE_RULES` 14377 字符 / 31603 UTF-8 字节、默认带环境块渲染提示词（基准设置）14658 字符 / 32220 字节为参照，测试锁定核心规则与完整渲染的字符数、字节数增长均不超过 5%（对应上限 15096 字符 / 33184 字节与 15391 字符 / 33831 字节；实际实现值见变更记录与证据目录）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/model-escalation.test.mjs` :: `派单166: 渲染提示词按新顺序给出默认 DeepSeek→最高档连续两轮未完成主体→先归档旧会话再建新会话与细化派单→最新 qwen max→千问返工两轮仍不达标或不可用→antigravity/gemini-4-neon→向用户汇报`
  - `tests/model-escalation.test.mjs` :: `派单166: 第三节默认 DeepSeek 且 AI 只选推理等级，唯一例外是第四节第 3 条难题升级与用户当次明确指定`
  - `tests/model-escalation.test.mjs` :: `派单166: 第四节第 3 条未到最高档先提推理等级，DeepSeek 最高档连续两轮未完成主体先检查派单与设计、写交接并归档重建细化派单`
  - `tests/model-escalation.test.mjs` :: `派单166: 被替换会话与新建会话规则同步难题升级的归档顺序，不残留返工永不换模型或最高档只汇报的旧表述`
  - `tests/model-escalation.test.mjs` :: `派单166: 难题升级仅可用实时目录最新的 qwen max，按独立片段识别并沿用 DeepSeek 的 provider 与 thinkingOptionId 契约`
  - `tests/model-escalation.test.mjs` :: `派单166: 千问选用后钉定同型号，返工两轮不达标或不可用或全部供应商失败转 antigravity/gemini-4-neon，再不行汇报用户且不再升级第三个 DSH 模型`
  - `tests/model-escalation.test.mjs` :: `派单166: 供应商故障只走容错不触发千问升级，DeepSeek 与升级后的千问都先换同一型号的其他供应商`
  - `tests/model-escalation.test.mjs` :: `派单166: 第五节各层子 agent 与第六节派单登记表同步默认 DeepSeek、难题升级链及换模型原因与结果记录`
  - `tests/model-escalation.test.mjs` :: `派单166: 全部渲染不含过时相反表述且仍硬锁标准 Gemini Neon、不恢复 AI 自由选模型`
  - `tests/model-escalation.test.mjs` :: `派单166: 共用推理分级文字常量与全部渲染的 SHA-256 保持 ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e`
  - `tests/model-escalation.test.mjs` :: `派单166 长度: 剔除派单188批准的R50单行后，核心规则与默认渲染提示词的字数和字节较改前基线增长均不超过 5%（上限合理）`

### REQ-10：跨主机派单并行与瓶颈规则——不设同时进行数量上限，有余量继续并行派发互不冲突任务，按需观察资源并先解决瓶颈（派单 169 乙 / R66，基线 v0.7.3）
- 状态：`active`
- 来源：派单 169（R66）乙项，用户追加规则（`artifacts/self-check-133/dispatch-169-requirement-order.md`）。只修改跨主机主控提示词 `shared/prompt.ts` 及其测试、需求/概览/变更记录；不改运行时、工具、设置，不触碰 dsh-orchestrator 或其他仓库工作树，不改版本号、不提交发版、不含任何合并/发版动作。
- 基线：等待上游 v0.7.3 正式发布后，再由 `origin/main` 抓取 tag `v0.7.3`（commit `7dd15d46c7747b5e65ef1391ff12b944d1da8fee`，含派单166难题升级链）并在本地 `feat/requirement-order` 分支基于该发布版提交；未基于旧 v0.7.2 改写。
- 原始需求：在跨主机主控提示词中补充并行派单规则（约 150 字内）：**不设同时进行数量上限；有余量就继续并行派发互不冲突的任务；派发前按需查看 CPU、内存、磁盘和模型额度，变慢时先定位瓶颈（换盘、分到其他主机），解决不了才减少并行；资源不够时按需求清单的顺序；大需求先定设计再并行，质量门禁不减少。** 合并或删除与之重复、冲突的现有句子（例如“派单前先排关键路径”“互不修改同一文件的独立任务可多会话并行”）；提示词总长度不增加。
- 验收场景与真实宿主契约：
  1. 新规则位于 `shared/prompt.ts` 的 `ORCHESTRATOR_CORE_RULES` 第三节（执行器选型与会话管理，派单相关章节）第 3 条会话归属与复用处，仅一条：`不设同时进行数量上限，有余量就继续并行派发互不冲突任务（每会话同刻一项）；派发前按需看CPU、内存、磁盘和模型额度，变慢时先定位瓶颈（换盘、分到其他主机），解决不了才减少并行；资源不够按需求清单顺序；大需求先设计再并行，质量门禁不减少。` 保留“每个执行会话同一时间只承担一个任务”的边界（每会话同刻一项）；不减少任何质量门禁，资源不足才按需求清单顺序减少并行，不预先设并行数量帽。
  2. 删除/合并冲突旧句：原第三节 DSH 选型子项的“派单前先排关键路径：相互独立的子任务（尤其是只读核实与实现）并行派发，不串在同一会话里；”被新并行规则取代；原第 3 条“每个执行会话同一时间只承担一个任务；互不修改同一文件的独立任务可多会话并行（可跨主机）。”整句合并进新规则。原同一子项后半“常规理由只解释为什么选该推理等级…难题升级另写明换模型原因”的非冲突语义保留为“理由只解释为何选该推理等级，不写模型自选/更强/更快/擅长；难题升级写明换模型原因。”不因删除并行前缀丢失派单理由口径。
  3. 原第四节创建会话句“不要在同一回合并发建多路，以免争用中继链路”与新“有余量继续并行派发、不设上限”易生歧义，删除该冲突尾句；保留“向同一目标主机派出多个独立会话时，**逐个单路调用 `create_agent`**，等上一个返回后再建下一个。”的 API 调用串行契约（逐个建会话不等于任务不能并行）。`prompt-render.test.mjs` 仍断言 `逐个单路调用 \`create_agent\``；现有“常规理由只解释为什么选该等级”断言位于第六节，不受第三节压缩影响，全部保持通过。
  4. 总长度不增加：基线 v0.7.3（`7dd15d4`）实测 `ORCHESTRATOR_CORE_RULES` 15033 字符、base 配置渲染 `buildCrossHostPrompt` 15314 字符；改动仅重写上述三行（保留句缩短、新规则一条、建会话句去尾），新核心规则仍 15033 字符、渲染仍 15314 字符（不增不降，未改版本号/依赖/运行时）。新增规则正文 118 字（不超过约 150 字），核心与渲染长度由回归锁定不超过改前基线。（派单 188 更新：唯一获批追加 R50 待确认卡片分工单行；剔除该单行后仍须保持上述 15033/15314 上限且总长度恰为基线加该行，见 REQ-11 场景 6 与绑定测试。）
  5. 先红后绿：新增 `tests/requirement-order-prompt.test.mjs` 在 v0.7.3 旧提示词上运行 3 项中 2 项失败（缺新并行规则要点；旧冲突并行句仍在），日志 `artifacts/self-check-133/fix-169/logs/cho-r66-red.log`；实现后 `cho-r66-green.log` 3/3 绿。随后跑本仓完整门禁（类型检查、构建检查、单元测试、结构测试、真实浏览器渲染验证，必要时 managed-install 编译）并记录于 `artifacts/self-check-133/fix-169/report-169.md`（不入 Git）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/requirement-order-prompt.test.mjs` :: `R66 跨主机并行规则：不设同时进行数量上限、有余量继续并行派发互不冲突任务、按需看 CPU/内存/磁盘/模型额度、变慢先定位瓶颈（换盘/分到其他主机）、解决不了才减少并行、资源不够按需求清单顺序、大需求先设计再并行、质量门禁不减少`
  - `tests/requirement-order-prompt.test.mjs` :: `R66 跨主机并行规则：删除/合并冲突的旧并行句，保留每会话同时一个任务、逐个单路建会话与理由口径`
  - `tests/requirement-order-prompt.test.mjs` :: `R66/R50 长度：剔除派单188批准的R50待确认卡片规则单行后，核心规则与基准渲染均不超过 v0.7.3 派单前实测；总长度恰为基线加该单行`
  - `tests/prompt-render.test.mjs` :: `section four covers a create_agent call that times out or fails`
  - `tests/prompt-render.test.mjs` :: `R51/166: sections five and six propagate default DeepSeek, the escalation chain, model-switch record and dispatch rationale`
  - `tests/model-escalation.test.mjs` :: `派单166: 第五节各层子 agent 与第六节派单登记表同步默认 DeepSeek、难题升级链及换模型原因与结果记录`

### REQ-11：R50 配套——主控提示词待确认卡片分工硬约束与 Paseo 0.22.4 SDK 对齐（派单 188）
- 状态：`active`
- 渲染面：`host-native`（理由：「待确认 · N」胶囊、单选/多选/纯问答合一确认卡片由 `session-workbench` R50 原生界面渲染并在其服务端执行程序级硬拦截；本仓无客户端组件、设置页或布局改动，只注入顶层主控提示词并锁定 SDK 版本，绑定测试均为提示词渲染/真实 hook 逻辑与清单锁定）。
- 来源：派单 188 用户原始指令（2026-12-23，R50 配套更新）：`session-workbench` 即将发布 R50（顶栏「待确认 · N」统一胶囊 + 单选/多选/纯问答合一卡片 + 服务端程序级硬禁子会话发卡），要求把配套分工约束写入 `cross-host-orchestrator` 注入给顶层主控的系统提示词；同时检查并精准对齐 Paseo `0.22.4` SDK。只改提示词、依赖/lock、测试与文档，不改运行时逻辑、工具、设置、`requirements.paseo` 与插件自身版本；不合入、不发版、不打 tag、不安装主机，普通推送 `origin/feat/r50-subagent-card-rule` 待验收后授权发版 `v0.7.5`。
- 派单 192 发版修订：派单 188 的「插件自身 version 保持 `0.7.4`」只约束待验收开发阶段（验收提交 `c096a9d0`）；获授权发版 `v0.7.5` 时由原版 `release.mjs` 在发版提交中把 `package.json` / `package-lock.json` 升至 `0.7.5`、`paseo-plugin.json` 描述前缀改为 `v0.7.5 ·`。`tests/sdk-pin.test.mjs` 不再硬编码插件版本，改为断言 `package.json.version`、`package-lock.json.version`、`package-lock.json.packages[""].version` 彼此相等且为合法 semver，并与清单描述前缀 `v<version> ·` 一致；SDK `0.22.4` 精确 pin、四包版本/解析地址/完整性、仅四包、无 `zod-aot`、`requirements.paseo >=0.22.2` 与实际安装版本断言全部保留。
- R50 真实宿主契约核验（只读 `session-workbench` 分支 `origin/feat/r50-pending-choices-capsule` `99b1088`）：`shared/choices.ts` 导出 `CHOICES_TOOL = "request_user_choices"`、`RESOLVE_CHOICES_TOOL = "resolve_user_choices"`；`server/choices/agent-tools.ts` 的发卡与撤回工具在 `execute` 入口先 `guardMainSession` 实时核验宿主会话身份（优先 `paseo.agents.get(agentId)`，旧 SDK 0.22.4 无 `get` 时回退 `agents.ref(agentId).refresh()`），无法核验或命中任一子会话信号即返回 `isError`，零写盘、零元数据、零发送，报错明确要求子会话回报父会话/主控；主会话发卡立即返回不阻塞，可继续执行不依赖用户的其他任务或派生子会话，用户提交后以 `<session-workbench-choices submitted>` 消息送达；`resolve_user_choices` 按 `cardId` 精准撤回/标已解决，`reason` 支持 `answered_in_chat`（用户已聊天直接答复）/`withdrawn`/`superseded`，已提交卡不可撤回、已撤回幂等、过期卡自动退场；`mode` 为 `multi`/`single`/`text` 合一卡片；`buildChoicePrompt` 本身也写明子会话不得发卡或撤回、须回报父会话/主控。
- 原始需求：① 在注入顶层主控的系统提示词中明确写配套分工，语言精炼、与既有风格一致：严禁子会话直接向用户弹出待确认卡片（服务端已程序级硬拦截，子会话调用必被拒）；执行会话/子会话遇到需要拍板、补充信息或歧义的问题一律停手向父会话/主控汇报；主控收到上报后，属于权限和事实范围内能自行判断的直接代答推进，确需用户拍板的再由主控在顶层主会话调用确认卡片工具（统一进入「待确认 · N」胶囊，单选/多选/纯问答合一）；发卡后若有不依赖用户回复的其他任务可继续并行推进，无需干等；用户已在聊天直接答复或问题过时调用 `resolve_user_choices` 按 `cardId` 撤回。② 检查 `package.json`（插件 `v0.7.4`）的 `@getpaseo/*` 依赖，若仍为 `0.22.3` 则精准对齐 `0.22.4`，同步 `package-lock.json`、SDK pin 测试与现时态文档；插件自身 `version` 保持 `0.7.4` 不改，`requirements.paseo` 保持 `>=0.22.2`。
- 验收场景与真实宿主契约：
  1. **规则位置与唯一性**：规则作为 `shared/prompt.ts` `ORCHESTRATOR_CORE_RULES` 第五节「分工与子 agent」第 6 条 `6. **待确认卡片分工（硬性约束）**：…`，位于第五节第 5 条之后、`# 六、`之前；`ORCHESTRATOR_CORE_RULES`、默认 `buildCrossHostPrompt` 及关闭 `list_target_projects`/关闭归档工具/不同等待秒数等全部渲染变体都携带且只携带一条；真实 `agent.open.before` 对顶层交互根会话注入的 `appendSystemPrompt` 携带完整规则，既有后台/子会话不注入过滤不变。
  2. **硬禁子会话发卡**：规则原文含「**严禁子会话直接向用户弹出待确认卡片**（服务端已程序级硬拦截，子会话调用必被拒）」，不得残留允许子会话发卡的相反表述；只约束子会话，不把发卡入口写给子会话。
  3. **子会话停手上报**：规则原文含「执行会话/子会话遇到需要拍板、补充信息或歧义的问题，一律停手向父会话/主控汇报」，位于主控判断之前。
  4. **主控分层处置**：规则原文含「主控收到子会话上报后，属于权限和事实范围内能自行判断的直接代答推进，确需用户拍板的再由主控在**顶层主会话**调用确认卡片工具 `request_user_choices`（统一进入「待确认 · N」胶囊，单选/多选/纯问答合一）」。
  5. **并发推进与按 cardId 撤回**：规则原文含「发卡后若有不依赖用户回复的其他任务可继续并行推进，无需干等；用户已在聊天直接答复或问题过时，调用 `resolve_user_choices` 按 `cardId` 撤回」，顺序为先 `request_user_choices` 后 `resolve_user_choices`。
  6. **提示词语言与长度**：规则为单行 306 字符（759 UTF-8 字节），无硬编码主机/会话 ID；`ORCHESTRATOR_CORE_RULES` 15033→15340 字符（+307 = 306 字符规则 + 换行）、33019→33779 字节（+760）；基准 `buildCrossHostPrompt` 15314→15621 字符、33636→34396 字节（均 +307/+760）。既有 R66 长度回归改为「剔除派单 188 唯一获批的 R50 规则单行后，其余文本仍不超过 v0.7.3 实测 15033/15314，且总长度恰为基线加该单行」；既有派单 166 的 5% 增长回归改为只对剔除 R50 单行后的改前既有文本计量，原基线 `14377/31603/14658/32220` 与上限不变，不借新规则放宽旧文本上限。
  7. **SDK 0.22.4 对齐与版本边界**：`package.json` devDependency `@getpaseo/plugin` 精确 `0.22.4`；插件 `version` 在待验收提交为 `0.7.4`，派单 192 授权发版 `v0.7.5` 时由 `release.mjs` 提升为 `0.7.5`，`package.json.version`、`package-lock.json.version`、`package-lock.json.packages[""].version` 必须彼此相等且为合法 semver，并与 `paseo-plugin.json` 描述前缀 `v<version> ·` 一致（`tests/sdk-pin.test.mjs` 不硬编码插件版本）；`package-lock.json` 根声明及 `@getpaseo/plugin`、`@getpaseo/client`、`@getpaseo/protocol`、`@getpaseo/relay` 四个包版本/解析地址/完整性同步 `0.22.4`，无其他依赖漂移且不引入 `zod-aot`；`paseo-plugin.json` `requirements.paseo` 保持 `>=0.22.2`。实际安装的 `node_modules/@getpaseo/plugin` 为 `0.22.4`。与 0.22.3 实测对比：`@getpaseo/plugin` 仅 `dist/server/lifecycle.d.ts` 与 `package.json` 版本变化（运行时 JS 未变），类型新增 `PluginCommandRunRequest.purpose` 的 `"port"` 取值并补充 `command`/`wrap` 说明，本仓不消费该命令运行钩子；`@getpaseo/client`（sync registry）、`@getpaseo/protocol`（attention/notification/preferences/validation 类型）、`@getpaseo/relay`（cloudflare adapter、encrypted-channel、secure-channel、新增 pending-sends）有上游变化，本仓插件源码只导入 `@getpaseo/plugin` 类型/值，运行时零直接导入其余三包。本机开发/发版宿主 `D:\software\Paseo\resources\app.asar` 内 `@getpaseo/server` 实测 `0.22.4`，`check-host-compile --managed-install` 以该真实宿主编译器验证。
  8. **先红后绿与边界**：旧代码（`origin/main` `fb41e49` + 未改提示词 + `@getpaseo/plugin 0.22.3`）运行新增 R50 提示词断言 6 项与 SDK pin 断言 3 项，9 项全红（`artifacts/self-check-133/fix-188/red-cho-r50.log`）；实现后同套件 9/9 绿，提示词/长度/server-hook 目标套件合计 103/103 绿。仅提交并普通推送 `origin/feat/r50-subagent-card-rule`，不合 `dev`/`main`、不发版、不打 tag、不安装主机；日志与证据全部位于 Git 外 `artifacts/self-check-133/fix-188/`，不提交任何临时文件。
- 验证级别：`auto`
- 自动化验证：
  - `tests/r50-subagent-card-rule.test.mjs` :: `派单188 R50: 全部主控提示词渲染在「分工与子 agent」第五节携带唯一的待确认卡片分工规则`
  - `tests/r50-subagent-card-rule.test.mjs` :: `派单188 R50: 严禁子会话直接向用户弹出待确认卡片，服务端程序级硬拦截且子会话调用必被拒`
  - `tests/r50-subagent-card-rule.test.mjs` :: `派单188 R50: 执行会话/子会话遇拍板、补充信息或歧义一律停手向父会话/主控汇报，主控能自行判断的直接代答推进`
  - `tests/r50-subagent-card-rule.test.mjs` :: `派单188 R50: 确需用户拍板的由主控在顶层主会话调用确认卡片工具，统一进入「待确认 · N」胶囊且单选/多选/纯问答合一`
  - `tests/r50-subagent-card-rule.test.mjs` :: `派单188 R50: 发卡后不依赖用户回复的任务可继续并行推进无需干等；用户已在聊天答复或问题过时调用 resolve_user_choices 按 cardId 撤回`
  - `tests/r50-subagent-card-rule.test.mjs` :: `派单188 R50: 真实 agent.open.before 注入到顶层交互根会话的系统提示词携带完整 R50 规则`
  - `tests/sdk-pin.test.mjs` :: `派单188/192 SDK pin: package.json/lock/paseo-plugin.json 版本一致且为合法 semver，精确锁定 @getpaseo/plugin 0.22.4，requirements.paseo 保持 >=0.22.2`
  - `tests/sdk-pin.test.mjs` :: `派单188/192 SDK lock: package-lock.json 根声明与四个 @getpaseo 包同步 0.22.4，且未引入 zod-aot`
  - `tests/sdk-pin.test.mjs` :: `派单188 SDK installed: node_modules 实际安装的 SDK 与声明 pin 一致为 0.22.4`
  - `tests/requirement-order-prompt.test.mjs` :: `R66/R50 长度：剔除派单188批准的R50待确认卡片规则单行后，核心规则与基准渲染均不超过 v0.7.3 派单前实测；总长度恰为基线加该单行`
  - `tests/model-escalation.test.mjs` :: `派单166 长度: 剔除派单188批准的R50单行后，核心规则与默认渲染提示词的字数和字节较改前基线增长均不超过 5%（上限合理）`

## 非目标与显式取舍

- 不修改 Paseo 本体、不直接操作内部持久订阅库：断线丢失通知的补偿（原 REQ-02）已退役——Paseo 0.22.2 宿主原生恢复补发（派单 134-D 实测证实），插件不再以自有标记消息补偿，也不代操作订阅。
- 无项目工作区（projectless_workspaces）能力声明上游尚未向插件 SDK 开放：工具描述与空结果 warnings 如实注明边界，不自建第二客户端绕行（用户已接受的平台边界）。
- 不用心跳唤醒会话：插件不做主机状态轮询；子会话结果唤醒依赖宿主原生订阅通知，运行中回合的排队结果由「及时投递」(REQ-01) 在工具间隙或超等待秒数时插入。
- 不绕公开 SDK：`cancelAgent` 仅在底层 DaemonClientCore、不在公开 PaseoApi，插件不调用；远端单独中断（不归档）、审批与模式切换保留准确 CLI 说明（外部 --host 直连端点或配对 URL，或在目标主机具权限前台同步执行），不自建第二客户端绕行。

## 需求变更记录

- `2026-12-23`（派单 188 / R50 配套，基线 `origin/main` `fb41e49` / `v0.7.4`，独占工作树 `C:\ai-work\cho-r50`，分支 `feat/r50-subagent-card-rule`，仅普通推送待验收，不合入、不发版、不打 tag、不安装主机）：新增 REQ-11。① `shared/prompt.ts` 第五节新增第 6 条「待确认卡片分工（硬性约束）」单行 306 字符：严禁子会话直接向用户弹出待确认卡片（服务端已程序级硬拦截，子会话调用必被拒）；执行会话/子会话遇需拍板、补充信息或歧义一律停手向父会话/主控汇报；主控在权限和事实范围内能自行判断的直接代答推进，确需用户拍板的由主控在顶层主会话调用 `request_user_choices`（统一进入「待确认 · N」胶囊，单选/多选/纯问答合一）；发卡后不依赖用户回复的其他任务可继续并行推进无需干等；用户已在聊天直接答复或问题过时调用 `resolve_user_choices` 按 `cardId` 撤回。工具名与行为按 `session-workbench` R50 分支 `origin/feat/r50-pending-choices-capsule` `99b1088` 的 `shared/choices.ts`、`server/choices/agent-tools.ts` 只读核验，不修改其任何文件。② `package.json` devDependency `@getpaseo/plugin` `0.22.3`→`0.22.4`，`npm install --no-audit --no-fund` 更新 `package-lock.json`（仅 `@getpaseo/{plugin,client,protocol,relay}` 四包版本/解析地址/完整性与根声明变化，4 packages changed，无 `zod-aot`）；插件自身 `version` 保持 `0.7.4`，`paseo-plugin.json.requirements.paseo` 保持 `>=0.22.2`，未改 `scripts/` 母版。③ 长度实测（Node v24.24.0，对照 v0.7.4 旧提示词）：核心规则 15033→15340 字符（+307）、33019→33779 UTF-8 字节（+760）；基准渲染 15314→15621 字符（+307）、33636→34396 字节（+760）。既有 R66 长度断言改为剔除唯一获批的 R50 单行后较 v0.7.3 基线不增且总长度恰为基线加该行；既有派单 166 的 5% 上限断言改为剔除该行后的既有文本计量，旧基线与上限不变。④ 先红后绿：新增 `tests/r50-subagent-card-rule.test.mjs` 6 条、`tests/sdk-pin.test.mjs` 3 条，旧代码（`fb41e49` + 旧提示词 + SDK 0.22.3）9 项全红（`artifacts/self-check-133/fix-188/red-cho-r50.log`）；实现后新增 9/9 绿，新增+长度+prompt-render+server-hook+model-escalation 目标套件 103/103 绿（`green-targeted-cho-r50.log`）。⑤ `REQUIREMENTS.md` / `OVERVIEW.md` 现时态条目与历史记录同步，`CHANGELOG.md` 顶部追加 `### Unreleased`（根 CHANGELOG 为唯一版本历史源，按 `check-docs` 硬门禁 OVERVIEW 不得保留 Unreleased 标题），全量门禁日志见 `artifacts/self-check-133/fix-188/gates-cho-r50.log`（不入 Git）。
- `2026-12-23`（派单 169 乙 / R66，基线 `origin/main` v0.7.3 `7dd15d4`，仅提示词，本地分支 `feat/requirement-order`，不改版本号不发版不合并不触碰 dsh）：新增 REQ-10。`shared/prompt.ts` 第三节新增一条并行规则：不设同时进行数量上限，有余量就继续并行派发互不冲突任务（每会话同刻一项）；派发前按需看CPU、内存、磁盘和模型额度，变慢时先定位瓶颈（换盘、分到其他主机），解决不了才减少并行；资源不够按需求清单顺序；大需求先设计再并行，质量门禁不减少。删除“派单前先排关键路径…”旧并行前缀与“互不修改同一文件的独立任务可多会话并行…”旧句并合并进新规则；保留常规/难题升级派单理由口径（压缩为“理由只解释为何选该推理等级，不写模型自选/更强/更快/擅长；难题升级写明换模型原因。”）；删除第四节“不要在同一回合并发建多路…”冲突尾句，保留逐个单路调用 `create_agent`、等上一个返回再建下一个的调用契约。新增 `tests/requirement-order-prompt.test.mjs` 3 条；先红 `cho-r66-red.log`（3 项 1 通过/2 失败）后绿 `cho-r66-green.log` 3/3。核心规则与基准渲染均保持 v0.7.3 派单前实测 15033/15314 字符，不增加；新规则正文 118 字。仅改提示词、测试与需求/概览/变更记录，不改运行时、工具、settings、依赖与版本号。
- `2026-12-23`（派单 166 乙，基线 dev `6f8029f` / v0.7.2，工作树 `.work/r65-cross` 分支 `feat/model-escalation`，只做提示词，仅本地改动，不提交不推送不发版、不改版本号、不触碰 dsh-orchestrator 或其他仓库/工作树）：新增 REQ-09 并修订 REQ-08、OVERVIEW 现时态 DSH 条目与 CHANGELOG Unreleased。① `shared/prompt.ts`：第三节第 1 条改为 DSH 默认目标主机实时目录最新 DeepSeek、AI 只选推理等级，唯一例外为第四节第 3 条难题升级与用户当次明确指定模型（调用契约默认只选实时条目 DeepSeek、仅难题升级可改用 qwen max，用户指定按指定执行）；第四节第 3 条改为未到最高档先提推理等级；DeepSeek 最高档连续两轮仍没完成主体时主控先检查派单是否过大、设计是否不够细，写交接、**先归档旧会话再建新会话**并细化派单，新会话可改用实时目录最新的 qwen max（独立片段 `qwen<版本>-max`，允许供应商/路径前缀与日期后缀，大小写不敏感，不误认 qwen-plus/notqwen4-max/qwen4-maxi，多版本同一比较器取最新，不写死日期名；`paseo provider models dsh-managed --json` 核实条目，`provider` 传 `dsh-managed/["<供应商>","<模型名>"]`，`thinkingOptionId` 只从该模型实际声明的 `thinkingOptions` 选并显式传入，契约同 DeepSeek）；千问选用即钉定同型号，返工两轮仍不达标或不可用（目录无此型号、全部供应商失败）按第 2 条转 `antigravity/gemini-4-neon`，仍不行按第 2 条向用户汇报，不再升级第三个 DSH 模型，AI 不得自由选模型，GLM 不进入升级链；仅提示词、用「可改用」，不声称程序强制或自动升级。② 供应商容错第 1 条标题限定仅指供应商故障，DeepSeek 耗尽/403/熔断不可用不触发千问升级，仍只换同一 DeepSeek 模型的其他供应商/全失败降级 Antigravity/按用户指定；升级千问后遇供应商故障先换其他供应商的同一千问型号（原会话返工仍钉定同型号），全部供应商失败转 Gemini Neon，不再换其他 DSH 模型；第 2 条触发同步千问不可用/全部供应商失败/返工两轮不达标。③ 第三节第 2 条 Antigravity 触发、第 3 条新建会话不可复用触发、第 5 条被替换会话（难题升级先归档旧会话再建新会话为例外，其余仍在确认新会话已读交接并续做后归档旧会话）同步；第五节第 5 条各层子 agent 继承默认最新 DeepSeek、仅按第四节第 3 条升级最新 qwen max、以及 DeepSeek 或千问不可用/失败的 Antigravity 降级且仍硬锁标准 Gemini Neon；第六节第 1 条派单常规理由只解释等级，升级或用户指定时写明实际模型/档位、来源原会话及换模型原因，第 2 条登记表记录换模型原因并在任务结束时补结果（是否完成、返工轮数，供评估默认模型）；清除「返工不更换 DSH 模型」「已是最高档仍不达标→汇报或评估切 Antigravity」「DSH 固定 DeepSeek」等相反/过时表述。④ 共用分级文字 `DSH_SCHEDULING_THINKING_TIERS` 未改，实际导出/渲染 SHA-256 仍为 `ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e`。⑤ 长度实测（Node v24.24.0）：核心规则 14377→15033 字符（+656，+4.563%）、31603→33029 字节（+1426，+4.512%），119→123 行；默认带环境块完整渲染 14658→15314 字符（+656，+4.475%）、32220→33646 字节（+1426，+4.426%）；测试锁定核心与完整渲染字符/字节增长不超过改前基线 5%（上限 15096/33184 与 15391/33831）。⑥ 先红后绿：新增 `tests/model-escalation.test.mjs` 11 条并更新 `tests/prompt-render.test.mjs` 3 条 R51 断言及第 5 节传播测试；旧实现上目标套件 73 项 59 通过 / 14 失败（`artifacts/self-check-133/fix-166/cross/red-targeted-old-prompt.log`；共用哈希用例在旧实现按预期保持通过），实现后同套件 73/73 通过（`green-targeted-final-prompt.log`）。仅改 `shared/prompt.ts`、`REQUIREMENTS.md`、`OVERVIEW.md`、`CHANGELOG.md`、`tests/prompt-render.test.mjs`，新增 `tests/model-escalation.test.mjs`；证据与门禁日志在 `artifacts/self-check-133/fix-166/cross/`（不入 Git）。
- `2026-12-23`（派单 154-A 发版前提·依赖对齐单独提交）：本机开发/发版宿主已是 Paseo `0.22.3`，`check-host-compile` 要求插件依赖与宿主一致，本仓原钉 `0.22.2` 过不了 `release.mjs`。`package.json` 已有的 `@getpaseo/plugin` 精确升到 `0.22.3`，`npm install --no-audit --no-fund` 更新 `package-lock.json`（仅 `@getpaseo/{client,protocol,relay,plugin}` 四个包的版本/解析地址/完整性变化）；`paseo-plugin.json.requirements.paseo` 保持 `>=0.22.2`，不改 `scripts/` 母版、不改版本号、不在此提交发版。两版接口逐字节相同；同步 `OVERVIEW.md` 当前 SDK 版本与本档案现时态公开契约版本，历史记录中的 `0.22.2` 保留。
- `2026-12-23`（派单 154-A / F-154A-01+F-154A-02，基线 dev `38975fd` / v0.7.1，仅推 dev 不发版）：① F-154A-01——`shared/prompt.ts` 导出唯一共用分级文字 `DSH_SCHEDULING_THINKING_TIERS`，删除旧混合口径与「统一口径」误称；CHO 显式传档句独立且只约束 `create_agent` 派单；dsh 同步拆出 `SCHEDULING_THINKING_TIERS` 与派发专属 `SCHEDULING_DISPATCH_DEFAULT_SEMANTICS`，返工只拼分级文字并保留「省略则沿用原任务等级」。两仓测试改为对实际渲染/实际导出文字计算固定 SHA-256（`ee9d89c6…34c88d8e`）并比对；新增 CHO 全渲染不含「省略时默认 high」。先红：旧代码 `tests/prompt-render.test.mjs tests/deepseek-order.test.mjs` 62 项 3 红；修后 62/62 绿。② F-154A-02——dsh 提示词第 6、7 条与 `dsh_dispatch` 描述限定本机约束，同机共注入跨主机主控规则时 `create_agent` 跨主机派单与全部耗尽后的降级按跨主机主控规则执行，并新增跨仓回归锁定。③ 仅改提示词、常量、注释、REQUIREMENTS、CHANGELOG/OVERVIEW 与测试，未改运行时；证据 `artifacts/self-check-133/fix-154/evidence-a/`（不入 Git）。
- `2026-12-23`（派单 144-M / CHO01，基线 dev `a265d0d` / v0.7.1，仅推 dev 不发版、不改版本号、不打 tag）：接入舰队共享脱敏模块关闭 CHO01。① `shared/private-text-redaction.ts` 与 237 条向量、门禁/发版脚本由 `sync-gates --apply --repos cross-host-orchestrator` 同步（三模板 SHA-256 与 `fix-144/shared-ready.md` 一致；`tests/fixtures/path-redaction-vectors.json` 入仓 237 条）。② `server/sanitize.ts` 重写为薄门面：删除全部路径/凭据/邮箱正则，`redactPrivateText` mode `all` + `redactEmails:true` + `<REDACTED>`/`<REDACTED_EMAIL>`/`[路径已隐藏]` + `maxLength:200` 标记 `…` 计入严格 ≤200；`describeError`/`redactSecrets`/`redactEmails`（兼容别名）/`sanitizeErrorText`/`sanitizeArchiveWarning` 全部经共享漏斗；保留深度 4 `[truncated]`、环 `[circular]`、非字符串结构字段透传；`notification-delivery` 日志节流/格式、`target-projects-tool` 成功 payload、`remote-archive-tools` 工具语义、提示词、归档守卫、投递逻辑零改动；功能字段 rootPath/cwd/ID/状态码原样。③ 新增 `tests/cho01-redaction-adoption.test.mjs` 6 条（四出口 Windows/POSIX 路径+凭据+邮箱、archive warning 嵌套/深度/占位、严格 200 边界秘密、cage POSIX 全形态、功能字段锁定、真实工具出口离线/归档失败/未提交改动原因保留）；`tests/sanitize.test.mjs` 按共享强语义更新 Bearer Authorization 期望并把 `describeError` 上限断言收紧为严格 ≤200；`tests/target-host-client.test.mjs` `sanitizeErrorText` 上限收紧 ≤200。先红后绿：旧代码上 `red-baseline-cho01-h.log` 5 红 1 绿（功能字段锁定旧实现已绿，用于回归防倒退），`baseline-log-sanitize-h.log` 三项泄漏红；修复后见 `fix-144/report-144-h.md`。证据 `artifacts/self-check-133/fix-144/`（不入 Git）。
- `2026-12-22`（派单 141 追加要求，R51，同一本地分支/隔离工作树，不推送不合并不发版）：用户补充“DSH 不可用时仍降级 Antigravity，但不再使用混合模型旧 Orchestrator/Hybrid Neon，改硬性锁定标准 Neon `Gemini Neon`（`gemini-4-neon`）”。主控已实测 cage 与公司-pc 的 `paseo provider models antigravity --json`：`Gemini Neon` 精确 ID `gemini-4-neon`，`thinkingOptionIds:["low","medium","high","xhigh"]`，`defaultThinkingOptionId:"high"`。仅改 CHO 提示词与断言/文档，未触碰 dsh 工作树（dsh 无 Antigravity 边界不变）：① `shared/prompt.ts` 第三节第 2 条硬性锁定标准 Neon `Gemini Neon`（`gemini-4-neon`），严禁自行改选其他 Antigravity 模型（含混合/编排器类等其他 Neon 变体）；降级前核实目标主机 `paseo provider models antigravity --json`（本机 `list_models`）含 `gemini-4-neon`；缺失/额度耗尽/需人工验证/不可用立即停止并让用户指定替代模型，不得自行更换；调用契约 `create_agent.provider` 固定 `antigravity/gemini-4-neon`，显式 `modeId:"full-access"`；`thinkingOptionId` 仅从该模型实时实际声明的 `thinkingOptions` 中按与 DSH 相同任务复杂度口径选取：只读/检索/机械修改 `low`/`medium`/`high`，常规实现/写测/排障 `high`，根因未明的疑难排障/并发状态机/架构决策/高风险评审 `xhigh`，拿不准 `high`，`thinkingOptions` 为空则不传。② 第四节第 2 条降级目标/核验/停止文案同步 `antigravity/gemini-4-neon`（`Gemini Neon`）并继承实际声明档位分级、为空不传；第 3 条返工后评估 Antigravity 仍锁定标准 Gemini Neon。③ 第五节第 5 条各层子 agent 递归锁定 `antigravity/gemini-4-neon`（`Gemini Neon`）、禁止其他含混合类变体、继承实际声明 `thinkingOptions` 选档与空不传。④ 渲染后提示词与各 controller provider 实际注入断言：保留 DSH 不可用/无 DeepSeek/全耗尽降级触发，锁定新模型/ID/档位口径，且全部渲染不再出现旧混合模型任何标识。⑤ 先红后绿：旧提示词上 `tests/prompt-render.test.mjs` + `tests/server-hook.test.mjs` 79 项 70 通过/9 失败（`artifacts/r51-dsh-deepseek/red-cho-gemini-neon.txt`），实现后 79/79 绿（`green-cho-gemini-neon-2.txt`）；其余全量门禁见报告 `artifacts/r51-dsh-deepseek/report-141.md`（不入 Git）。
- `2026-12-22`（派单 141 / R51，基线 `origin/dev` `a7caa43` / v0.7.1，仅本地分支 `feat/dsh-deepseek-only` 提交，不推送不合并不发版）：新增 REQ-08。仅修改主控提示词 `shared/prompt.ts`（同源同步 `ORCHESTRATOR_CORE_RULES` 与渲染测试，不改运行时/工具/settings）：① 第三节重写为“DSH 固定使用目标主机实时目录中的 DeepSeek 模型，有多个 DeepSeek 版本时取最新版本；AI 只决定推理等级，不自行选择或改选模型，不得写死带日期模型名；用户当次明确指定其他模型时除外”，调用契约给出确定最新规则（点分版本号数值更高者优先，同版本比较尾部日期/构建号数值较大者更新，仍相同按模型名自然字典序降序，与目录顺序无关），`thinkingOptionId` 只能取自该 DeepSeek 条目实际声明的 `thinkingOptions`；嵌入与 dsh `SCHEDULING_THINKING_POLICY` 逐字一致的统一推理口径（low/high：范围明确的只读检索/机械修改；high：方案已定的实现/写测/常规排障；max：根因不明的疑难/并发与状态机/架构决策/高风险评审；拿不准 high；省略默认 high，不支持取最近已声明档）；删除“综合能力最强模型/主力模型配 high/响应更快模型/选型理由”等旧自选话术；DSH 降级触发仅看实时目录无 DeepSeek 或该 DeepSeek 模型全部供应商耗尽。② 第四节供应商故障只做“同一 DeepSeek 模型换供应商”，删除“先尝试 DSH 池内其他可用模型”，全供应商 403/熔断/不可用才按现有规则降级 Antigravity；Neon 锁定、停止汇报、远程 update/CLI 工具契约、create 超时重试全部保留；返工升级只提高 `thinkingOptionId`，已是最高档仍不达标由主控重审方案或按现有规则评估 Antigravity。③ 第五节执行器策略与第六节派单字段/理由同步（仍写明执行器、实际模型与推理等级，理由只解释等级，不写模型自选/更强更快/擅长项；登记表记录推理等级）；Antigravity 当时仍沿用旧 Hybrid Neon 锁定（随后用户追加要求改为标准 Gemini Neon，见下一条）。④ 先红后绿：旧代码上 4 条新增 R51 断言 + 更新后的 R8-V2 第五节断言共 5 红（`artifacts/r51-dsh-deepseek/red-cho.txt`），实现后 `tests/prompt-render.test.mjs` 52/52 绿。其余 CHO 门禁见 `artifacts/r51-dsh-deepseek/` 与报告 `report-141.md`（不入 Git）。
- `2026-12-22`：派单 140-B（R46 终审立项根治 CHO-R1，基线 dev `ac2aae7` / v0.7.1，仅推 dev 不发版、不改版本号、不打 tag）。`server/target-projects-tool.ts` 获取后取消检查移入释放连接的 try/finally 保护块：原检查在 try 之外，abort 恰落在远端客户端获取后的微任务窗时抛错跳过 release，遗留一个远端观察客户端至插件 dispose；修后任何时序恰好一次释放。`resolveTargetHost` 全部调用方对称性核对：`remote-archive-tools.ts` `runArchiveCall` 获取后立即进内层 try/finally，无缺口（源码核对 + 同角落确定性时序测试锁定）。新增 `tests/fix140b-cho.test.mjs` 2 条（客户门控先 resolve、abort 作为下一微任务注入的确定性时序；主用例旧代码红 dispose 0≠1，对称用例绿）。修后全量 361 单测 + 16 UI 结构 + 10 真实浏览器 verify:ui 全绿。REQ-03 新增验收 3 与 2 条绑定；CHANGELOG Unreleased 与 OVERVIEW 选址工具段同步。出口表核对：无自有 RPC、工具错误出口统一脱敏、运行时零本地 fs 操作、功能路径字段按规则保留，无主目录泄漏面（依据见 fix-140b 报告）。证据 `artifacts/self-check-133/fix-140b/`（不入 Git）。
- `2026-12-22`：派单 137-B（R46 集中根治 S7/S1 + C1，audit-136-z1 立项，基线 dev `51dd0fc` / v0.7.1，仅推 dev 不发版）。S7：删除 `notification-delivery.ts` `onControllerHook` 死代码（deps+三处 tap，无生产消费者）与仅测该钩子的测试/夹具转发，清理 `sanitize.ts`/`notification-delivery.ts` 现时态引用已删补发模块注释；保留 `isRecoveryMessage`/`RECOVERY_MESSAGE_PREFIX` 过渡兼容与及时投递核心零变化。S1：`verify-ui.mjs` after() 移植 SW-01 有界收尾（5s 帽+SIGKILL+closeAllConnections+故障隔离），最坏时序探针旧无界 HANG 红→新有界 ~5s 绿。C1：`requirements.paseo` >=0.22.2（REQ-02 退役依赖 0.22.2 原生恢复补发）。新增 `tests/retirement-teardown-contract.test.mjs` 契约锁（3 红→绿）并绑定 REQ-01。OVERVIEW/CHANGELOG 同步。全门禁绿 + sync-gates --check 0 违规。证据 `artifacts/self-check-133/fix-137b/`（不入 Git）。
- `2026-12-22`：派单 134-D 阶段 B（退役 REQ-02「中继恢复补发」，仅推 dev 不发版）。阶段 A 隔离实测（真实 0.22.2 中继 DO + 双 daemon + TCP 断线代理 + 真实 subscribe_agent）证实宿主原生覆盖全部场景，0.22.0 红基线复现失聪；阶段 B 补测 S-Prestart/S-long 通过。先红后绿删除 `server/child-notify-recovery.ts` 与 `tests/child-notify-recovery.test.mjs`、`index.server.ts` 补发接线（createChildNotifyRecovery/onControllerHook/agent.create.after/settingsChanged/dispose）、`shared/settings.ts` 与 `client/settings.tsx` 三个设置项及其校验/修复/回退；旧设置残留三键由 schema 剥离、加载保存不报错且其余值不丢（settings.test.mjs 134-D 用例）。「及时投递」行为零变化（notification-delivery 仅内联同值 RECOVERY_MESSAGE_PREFIX 常量以 sever 对已删模块的依赖，候选过滤与全部测试不变）；主控提示词第九节第 3 条补 closed 子会话 `send_agent_prompt` 续派一句并加渲染测试。REQ-02 标 retired 附退役依据（含 S-C2-activeChild 差异接受理由与 bound_to_parent 副作用）。红基线 `artifacts/self-check-133/retire-134d/red-baseline-134d-b.log`（单测 4 红 + 浏览器 1 红，恰为新增 5 条）。
- `2026-12-22`：派单 134-A（audit-133-g2 §5 根治，仅推 dev 不发版）：先红后绿修复 `G2-CHO-01` — `server/child-notify-recovery.ts` `runRecovery` 区分父 `refresh()` 抛错（瞬时 RPC 故障：置 `hadRetryableDeliveryFailure`、按连续失败节流记日志、跳过本轮触发既有 4 次 / 15s 退避重试次轮补发）与返回 null（父缺失/已归档：跳过不重试），根治恢复期瞬时 RPC 故障窄窗口下子会话完成补发被静默永久丢弃。REQ-02 新增验收场景 6 与 2 条测试绑定（含 null 锚用例）；测试替身新增 `failRefreshOnce` 瞬时抛错注入；CHANGELOG.md 顶部新增 Unreleased。红基线留证 `artifacts/self-check-133/fix-134a-rpt-cho/red-baseline.log`（418 用例 417 绿 1 红，恰为新增瞬时抛错用例）。
- `2026-12-20`：建档。REQ-01 纳入线上必修 G1-00（钩子驱动 running、热重载补登记、worker/子会话保护，commit 05ac241）；REQ-02 纳入 G1-01/04/08（唯一 messageId、单父重试、增量持久化，commit ce17631）；REQ-04 纳入 G1-11（损坏脱敏）；REQ-06 纳入设置即时生效。依据派单 51-A 与 artifacts/goal-zero/r1-audit-G1.md、report-51a.md。
- `2026-12-20`：派单 65-A 根治 R2-G1-01（armPoll 在途单飞，设置保存/开关切换不再叠加轮询链；REQ-02 绑定新增）、R2-G1-02（turn.before 无条件登记合格根会话，投递禁用期热重载后中途启用即时恢复；REQ-01 场景 3、REQ-06 场景 2 与绑定更新）、R2-G1-07（CHANGELOG 补齐 v0.6.6 并新增 Unreleased）。新增 R2-G1-01/02 回归（20× 稳定）。依据 artifacts/goal-zero/r2-audit-G1.md、r2-ledger.md。
- `2026-12-20`：派单 76-A 根治 R23（2026-12-20 用户实机截图：公司-pc 升级重启重连后，3 个早已完工关闭的历史主控被假完成通知唤醒）。REQ-02 增补「纯 D 类绝不投递/唤醒、纯 C 类仅提醒活跃或等待中父会话」原始需求、验收场景 1 改写与场景 4/5、5 条回归绑定；既有 6 处测试按新契约同步更新（4 处旧契约断言改写 + 2 处夹具/刺激源调整，逐条依据见 artifacts/goal-zero/fix-76A/report.md）。SDK 精确对齐 0.22.1（四台主机均已升级）。恢复测试 54 用例先红后绿、20 连跑 0 失败。
- `2026-12-20`：R26 派单 82-B1 补齐真实浏览器 E2E（REQ-06 新增验收场景 3 与 5 条 verify:ui 绑定）：忠实 0.22.1 PageLayout 壳体 + useSettings 宿主文档契约替身（loading→ready、schema 校验、revision 乐观并发、saving 窗口），真实点击/键盘输入驱动行级错误映射、保存禁用态、投递开关即时生效与增删行布局。依据 artifacts/goal-zero/r26-test-audit/report.md §二 G4 与 dispatch-82b1-r26-ui-e2e-batch1.md。
- `2026-12-20`：派单 89-A 根治 R3-G1-01/02（R3 复查）。R3-G1-01：shared/settings.ts 跨禁用窗口 Td 注释陈旧 D 类语义「rebuild subscription」更正为「log-only, never delivered」，与 child-notify-recovery.ts 单一口径（76-A 漏同步）。R3-G1-02：恢复开关关闭时合并窗口/轮询的任意非法/越界值由唯一验证权威统一修复（CH-L3 契约，上次有效持久值优先否则 schema 默认），清理 client/settings.tsx 仅判 Number.isFinite 的局部回退；REQ-06 新增验收场景 4 与 3 条绑定（单测 + verify:ui 真实点击）。先红后绿：旧代码 4 条修复单测 + 浏览器用例红（保存被禁用输入阻断），修复后全绿。依据 artifacts/goal-zero/r3-audit-G1.md 与 dispatch-89a-r3-fix-g1.md。
- `2026-12-20`：派单 100-B 根治 G1-07（必修，audit-98-g1 §3）并同步 G1-08 措辞/模块名与 >=0.22.0 底线。REQ-01 新增验收场景 4（verifiedRoot 身份门控 + 最坏时序对抗）与 6 条先红后绿绑定：旧代码上 queue 快照先于 refresh 到达时 worker/子会话被误发 promote（6 红），修复后身份确认前 0 次 promote、根主控确认后立即投递（全绿）。G1-08：target-projects-tool 工具描述/注释/空结果 warning 与 OVERVIEW 现时态段更新为「projectless 自 0.22.0 落地、按客户端能力 opt-in、插件 SDK 连接上游边界」口径（测试断言同步）；notification-delivery 宿主模块名 agent/finish-subscriptions → agent-subscriptions。清单 requirements.paseo 升至 >=0.22.0；门禁模板经 sync-gates --apply 同步（check-log-sanitize 覆盖 process.write、release 强制 managed-install、release-selftest 负向用例）。依据 artifacts/optimize-check-97/audit-98-g1.md 与 paseo-island/dispatch-100b-cho-reporter.md。
- `2026-12-21`：派单 106-B（R35，仅推 dev 不发版）新增 REQ-07 原生跨主机软归档。抽离 server/target-host-client.ts（QueryDeadline/QueryCancelled/QueryDeadlineExceeded、firstNonBlank、主机目录核验与 remoteApi 获取/恰好一次释放、retryHintFor/cancelledResult），list_target_projects 行为与 45s 预算零回归；新增 server/remote-archive-tools.ts 的 archive_remote_agent / archive_remote_workspace（25s 单预算、signal 取消即止、自归档/运行中拒绝、已归档幂等、工作区全分页活跃核查 fail-closed、force 不可绕过活跃拒绝、warnings 阻断不自动 force）；server/sanitize.ts 新增统一 sanitizeErrorText 出口（邮箱+凭据脱敏后限长 200，describeError/redactSecrets 日志契约不变）并声明进 paseoGates.sanitizers；index.server.ts 按 capabilities 独立挂载三工具并传三个 include 开关；shared/prompt.ts 第三节第 3/5 条挂载时优先原生工具、禁用时平滑降级，全部渲染禁止 Start-Process 后台延时自归档并保留 stop/permit/mode 准确 CLI 说明。先红后绿：基线 1b8d06d4 生产源码零改动跑出 353 用例 337 绿 16 红（红基线落盘 artifacts/wave5/r35-cho/red-baseline.txt），实现后 408 单测全绿。tests/server-hook.test.mjs 7 处工具挂载数量断言按派单 106-B 新契约同步（默认 1→3 工具、独立禁用语义，属契约更新而非削弱断言）。依据 paseo-island/dispatch-106b-r35-cho-remote-archive.md 与 tmp/host-capabilities-20261220/handoff-remote-archive-to-plugin-session.md。
- `2026-12-21`：派单 120-A（0.22.2 全量自检根治，仅推 dev 不发版）：先红后绿修复 `G1-CHO-03`（`target-host-client.ts` `release()` 吞错防覆写成功结果或逃逸异常）、`G1-CHO-04`（`notification-delivery.ts` `refresh()` 返回 `null`/缺 `agent` fail-closed）、`G1-CHO-05`（`client/settings.tsx` 行级错误按 `row.key` 索引与删除同步清理、`reset()` 返回值校验与 toast 提示）；`G1-CHO-01` SDK `@getpaseo/plugin` 升至 `0.22.2`（`requirements.paseo` 保持 `>=0.22.0`）；`G1-CHO-02` 补齐 `CHANGELOG.md` `v0.7.0` 中 `106-B` 记录、移除 `OVERVIEW.md` 残留 `### Unreleased`、更新 `paseo-plugin.json` 简介及 5 处现时态版本字面量至 `0.22.2`。红基线留证 `artifacts/self-check-0222/fix-120-a/red-baseline.log`。
- `2026-12-21`：派单 109-B（F1 必修根治，audit-108b 立项，仅推 dev 不发版）：REQ-07 验收场景 3/4 措辞修订——归档阻断/失败的完整结构化 warnings/error 经脱敏后返回（文本与 structuredContent 双出口同口径），绝不回显原始凭据或邮箱，code/plugin/数值/布尔结构字段完整保留。server/sanitize.ts 新增 sanitizeArchiveWarning 递归脱敏权威（message 经 sanitizeErrorText；params 任意字符串与嵌套数组/对象字符串值经 redactSecrets+redactEmails 后限长 200，有界深度 4 层 + WeakSet 循环引用保护）；remote-archive-tools.ts 阻断分支 payload.error/warnings 与文本 detail 全部消费脱敏值，全文件横扫其余 structuredContent 出口仅业务字段无同类遗漏。修正 tests/remote-archive-workspace.test.mjs 原「structuredContent.error 保留凭据键值对原文」失真断言为全出口脱敏强断言，新增 warnings params 嵌套脱敏与循环引用防护 2 条回归。先红后绿：旧代码 3 红（error 双出口/warnings 嵌套/循环引用），证据 artifacts/wave6/fix-109b/red-baseline.txt（不入 Git）。共享母版 scripts/repos.mjs 白名单同步 sanitizeErrorText（F3），sync-gates --check 恢复 10/10 aligned。依据 paseo-island/dispatch-109b-fix-ag-sw-cho.md 与 artifacts/wave6/audit-108b-ag-sw-cho.md。
