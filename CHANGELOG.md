# Changelog

## v0.7.9（2026-12-25）

### 派单 240-L-r2（R104+R105 复审 3 项插件可修复收口）：归档复查措辞纠偏、阈值零缩水、文档一致性（推送 `origin/dev`；不改 main、不打 tag、不发版、不改版本号、不安装或重载插件）

- **[修复引入-1] 归档报错后权威复查措辞纠偏（`server/remote-archive-tools.ts` 283–305 行附近）**：宿主 `agent-manager.js:2662-2668` 先 `markRecordArchived` 持久化 `archivedAt` 再 `closeAgentRuntime`；清理若在移除 live 条目之前抛错，live 投影 `archivedAt` 仍为 null，但持久化归档可能已提交。因此 `archive()` 抛错且复查仍返回 live 会话、`archivedAt` 为 null/缺失/空串时，不再断言“复查显示 archivedAt 尚未写入，归档未生效”；工具仍 `isError:true`，保留原始脱敏报错，并如实回报“归档调用报错，运行时仍在且持久化归档状态可能已提交（状态未知/不一致）；工具未自动重试归档，请核实后再决定后续操作”。复查快照不可读、复查抛错/超时仍报失败并说明状态未知；已写入非空 `archivedAt` 的成功+脱敏 `hostWarning` 路径不变。工具描述同步；`tests/remote-archive-agent.test.mjs` 更新措辞/反断言并加强描述断言；`REQUIREMENTS.md` REQ-07 验收项 15、绑定同步。
- **[建议-4｜R105 引入] 恢复第 134 行原文阈值（`shared/prompt.ts`）**：改回“上下文接近上限、报错无法恢复、需要跨执行器切换、用户当次明确指定其他模型或按第四节第 3 条难题升级、并要求新会话先读交接说明从现场续做”，与 151 行同一阈值，绝不放宽为“报错难恢复”。为严格守住原预算，仅进一步精简同文件其他行真正零语义损失的冗余虚词：第 102 行“而”、103 行“也/并”、107 行“且”、110 行“并”、133 行“先/再”、139 行“也”、140 行“都”等，不改变任何约束阈值或行为条件；`无人值守开关仍须显式开启` 等被断言措辞原样保留。相对 R104 原版现行共 12 行改动（新规则 135 行 + 其余 11 行等义精简）：并行条 253→371 字符（643→997 UTF-8 字节，+118/+354），11 行合计 −118 字符/−354 字节；最终核心规则 **15399 字符 / 33812 字节**、基准渲染 **15680 字符 / 34429 字节**，字符与字节预算均未调高。`tests/requirement-order-prompt.test.mjs` 新增 r2 显式断言“报错无法恢复”“从现场续做”“上下文接近上限”“需要跨执行器切换”，并反断言“报错难恢复”不存在。
- **[可选-5] 文档一致性**：修正本文件 R105/R104 标题、`OVERVIEW.md` R105/R104 历史条目与 `REQUIREMENTS.md` 顶栏/R105/R104 变更记录中“留本地 dev 不推送”的过时表述为已随 r2 收口推送 `origin/dev`；`OVERVIEW.md` 第 7 行 R93 字节数 `33756/34373` 明确标为当时历史记录，并指向现行口径核心 `33812` 字节/渲染 `34429` 字节（字符数均未变）。新增本 r2 小节、OVERVIEW r2 日期条目与 REQUIREMENTS r2 变更记录。
- **先红后绿与全套实测**：在 `a936c2e` 旧代码上先改/加断言，定向 4 文件（`tests/remote-archive-agent.test.mjs`、`tests/requirement-order-prompt.test.mjs`、`tests/prompt-render.test.mjs`、`tests/prompt-boundary-207b.test.mjs`）**96 项，93 通过 / 3 失败，exit 1**（live archivedAt null 措辞与描述断言、第 134 行阈值原文断言；日志 `artifacts/self-check-240/logs-240-L/red-r2-targeted.log`）。实现后同命令 **96 / 96 通过，0 失败，exit 0**（`green-r2-targeted.log`；轨迹：首次绿跑 95/96，`prompt-render` 仍断言“无人值守开关仍须显式开启”，已恢复“仍”并改由第 133 行冗余虚词“再”抵消预算，未放宽断言）。经统一测试调度器 `run --label 240-L-r2-npm-test -- npm test`：单元 **446 / 446**、UI 结构 **16 / 16**、真实无头浏览器 `verify:ui` **10 / 10** 全绿，exit 0（`r2-full-npm-test-scheduler.log`）。各门禁结果见报告 `artifacts/self-check-240/report-240-L.md` R105-r2 章节（报告、日志不入 Git）。

### 派单 240-L 追加（R105）：调度规则扩展多机合理分担（同批目标 v0.7.9；与 R104 分开提交，已随 240-L-r2 收口一并推送 `origin/dev`；不改 main、不打 tag、不发版、不改版本号、不安装或重载插件）

- **用户新增调度规则原话**：“笔记本和另外两台 PC 主机也可以合理地进行调度，如果它们能分担的任务，也尽可能让它们去分担，这个规则也要放到之前给你定的调度规则里”。
- **`shared/prompt.ts` 第三节第 3 条并行派单条扩展**：把原“不同主机优先分担只读审查、核查和实测”扩展为清楚完整的规则，并保留原并行不限、按 CPU/内存/磁盘/额度看余量、变慢先换盘或换机、无解才减并行、资源紧张按需求顺序派、每会话只做一项、有可独立推进需求且某主机有余量当轮就派、大需求先设计再并行、质控不减、requirement/assignees 归属、禁止自带全局锁、重型套件只走测试调度器且超限即回报全部约束。新增四类要点：① 派单前比较**设置中登记的全部在线目标主机**余量，能分担就分担，不默认集中到一台；② 开发、测试、审查、核查、实测只要能独立完成，都可分担给其他主机；③ 跨机开发须从远端仓库取指定提交，在独立分支上开发并推送，禁止两台主机同时改同一分支；④ 依赖共享目录、专属环境或登录态的任务留在对应主机。不写死任何主机名（以设置里登记的目标主机为准），旧只读窄口径已删除。
- **预算未调高（全部改动共 13 行，前后全文见报告 R105 章节）**：并行派单条含 `- ` 253→371 字符（UTF-8 643→997 字节，+118 字符/+354 字节）；新增全部由同文件其他 12 行等义精简抵消——第一节核心原则 1–6（102–107 行）、第二节任务目录（110 行）、第三节会话归属与复用前两条（132–134 行）、第三节权限原因与做法（139–140 行），合计 -118 字符/-354 字节。末次实测核心规则 `ORCHESTRATOR_CORE_RULES` 仍 **15399 字符 / 33812 字节**，基准渲染 `buildCrossHostPrompt` 仍 **15680 字符 / 34429 字节**，字符与字节预算均未调高；R50/207-B 精确基线（剔除 R50 后 15092/15373）保持不变。
- **测试先红后绿**：旧提示词配更新后的断言运行 `tests/requirement-order-prompt.test.mjs tests/prompt-render.test.mjs tests/prompt-boundary-207b.test.mjs tests/model-escalation.test.mjs tests/remote-archive-prompt.test.mjs tests/r50-subagent-card-rule.test.mjs tests/deepseek-order.test.mjs`：**97 项 94 通过 / 3 失败，exit 1**（R66 必需要点缺新规则、240-C 逐字锁定条长不符、新增 R105 四要点用例；日志 `artifacts/self-check-240/logs-240-L/red-r105-targeted.log`）。实现后同命令 **97 / 97 通过，0 失败，exit 0**（`green-r105-targeted.log`）。红→绿过程中同步修正两处测试自身期望：R105 条长/字节常量取实际渲染值 371 字符/997 字节（原误填等义候选 358/958），以及 `tests/prompt-render.test.mjs` 中随等义精简 `默认即为`→`默认即` 同步的唯一旧断言（仍断言 agent 间默认 `steer`、默认不会直接中断、服务端自动降级 `queue`、显式 `interrupt`/`queue` 全部保留）；`tests/requirement-order-prompt.test.mjs` 更新 R66 要点清单、240-C 逐字文本/条长/字节断言并新增 R105 四要点、不写死主机名、保留全部旧约束的独立用例，未削弱旧断言。
- **全套与门禁**：经统一测试调度器 `node ..\scripts\test-scheduler.mjs run --label 240-L-R105-npm-test -- npm test`：单元 **445 / 445**、UI 结构 **16 / 16**、真实无头浏览器 `verify:ui` **10 / 10** 全绿，exit 0（`r105-full-npm-test-scheduler.log`）。`typecheck`、`build:check`、`check-host-compile --managed-install`、`check-requirements`、`check-docs`、`check-log-sanitize`、`sync-gates --check --repos cross-host-orchestrator` 结果见报告 `artifacts/self-check-240/report-240-L.md`（报告、日志均不入 Git）。
- **文档同步**：`REQUIREMENTS.md` 顶栏最后更新、REQ-10 标题/用户原话原始需求/现行规则引文/验收项 1/15/16/测试绑定、需求变更记录；`OVERVIEW.md` 现时态并行派单条与 2026-12-25 日期历史条目；本 `CHANGELOG.md` `## Unreleased`。与 R104 分为两个独立本地 `dev` 提交。

### 派单 240-L（R104）：归档工具与投递设置修复（目标 v0.7.9；本地 `dev` 提交后已随 240-L-r2 收口推送 `origin/dev`；不改 main、不打 tag、不发版、不安装或重载插件，版本保持 0.7.8）

- **工作区归档不再支持强制（`archive_remote_workspace`）**：`server/remote-archive-tools.ts` 移除输入 `force`，strict schema 对 `force` 任何取值一律拒绝；实现固定调用 `workspaces.archive(workspaceId, { force: false })`，输出 `forced:false` 只反映实际调用。真实 Paseo 0.22.4 `handleArchiveWorkspaceRequest` 在 `force:false` 时由 `createRunningAgentsCheck` 拦截 `lifecycle === "running"` 或存在 `activeTurnId`/`pendingTurnClaim` 的会话，由 `createBackingDisposalCheck` 对将销毁的 Paseo 拥有 backing 拦截 Paseo 管理 worktree 未提交改动（含未跟踪，`worktree.uncommitted_changes`；git 无法检查→`check_failed`）与受管非空目录（`directory.not_empty`），外部目录不删除也无此告警。窗口期出现运行中会话时宿主返回 `archivedAt:null` + `error` + `warnings`，工具脱敏后如实回报完整结构化结果，绝不自动重试或强制，文本说明确需强制只能由用户在 Paseo 客户端界面自行决定。
- **已知限制（不宣称原子化）**：工具调用前全分页活跃核查与宿主 `force:false` 复核之间仍有窗口——初查通过后新出现且宿主复核时已空闲的刚建会话不触发运行中检查，会随工作区被归档；宿主复核通过后到实际回收之间新启动的运行中会话也不保证拦住。上述边界同步写入工具说明、`shared/prompt.ts`、`REQUIREMENTS.md` REQ-07 与已知限制；提示词原生工作区指引不再出现 `force:false` 默认值、`force:true` 透传或 `force` 不可绕过，写明不接受 `force`、始终非强制、宿主归档时再次核查、两次核查非原子有窗口、报错如实回报且绝不自动重试、强制由用户在 Paseo 界面自行决定；CLI 回退命令的 `--force` 措辞保留不变。
- **会话归档使用规范 id 并二次判定主控自身（`archive_remote_agent`）**：真实 0.22.4 `agents.ref(id).refresh()` 经 `handleFetchAgent`→`resolveAgentIdentifier` 支持完整 id、唯一短前缀、唯一标题并返回规范 `agent.id`，而 `archive()` 把 handle 绑定 id 原样送出且宿主 `archiveAgentForClient` 不解析前缀/标题。工具保留原始精确 id 的预检自归档（先于任何请求），refresh 后用规范 id 再次判定 `isSelf && canonical === context.agent.id`（主控自身短前缀与标题均被拒且不打开规范归档句柄），随后只用规范 id 句柄归档并在 alreadyArchived、成功、运行中拒绝、错误中一律回报规范完整 id。
- **归档报错后以权威状态判定，绝不自动重试**：真实 0.22.4 `archiveAgentUnlocked` 先 `markRecordArchived` 持久化 `archivedAt`，再 `closeAgentRuntime` 清理；清理阶段抛错会令 `archive()` 拒绝但 `archivedAt` 已写入。工具仅在 `archive()` 抛出非 `QueryCancelled`、非 `QueryDeadlineExceeded` 错误时，在剩余共享预算内对规范句柄 `refresh()` 恰好一次且绝不重调 `archive()`：`archivedAt` 已写入→成功 payload 使用权威刷新值并附脱敏 `hostWarning`（含脱敏后的宿主报错、说明清理阶段报过错与归档已生效、进程是否仍有残留未经核实）；**240-L-r2 措辞纠偏**：若复查仍返回 live 会话且 live 投影 `archivedAt` 为 null/缺失/空串，不得断言“尚未写入/归档未生效”（宿主先落盘 `archivedAt` 再 `closeAgentRuntime`，清理在移除 live 条目之前抛错时投影仍为 null 但持久化归档可能已提交）→仍 `isError:true`，保留脱敏原始归档错误并如实说明归档调用报错、运行时仍在且持久化归档状态可能已提交（状态未知/不一致），工具未自动重试、请核实后再决定后续操作；快照不可读/复查抛错（含复查超时）→仍 `isError:true`，保留原错并说明状态未知，不吞错不误报成功。取消与超时保持原契约、不进入复查；远程客户端仍恰好一次释放。工具描述同步规范 id、`hostWarning`、不自动重试与上游“状态检查与归档之间仍有窗口、公开接口无条件归档”限制。
- **设置未就绪时不得打断主控**：`index.server.ts` 仅在设置状态为 `ready` 时向 `createNotificationDelivery` 传入真实保存值，loading/invalid/初始读取拒绝一律传 `null`；`server/notification-delivery.ts` 的 `enabled()` 改为仅在非空且 `notificationDeliveryEnabled === true` 时启用，不再回落到“默认开启、120 秒”。loading/invalid/读取失败期间过期排队项与工具间隙均不布防、不打断；会话登记、running、attach/订阅照常进行。初始 `settings.read()` 成功且 ready 时立即调用 `settingsChanged()`，期间登记的会话按真实保存值立即重算（ready 且关闭不打断；ready 且 3600 秒不按 120 秒提前打断，到 `enqueuedAt + 3600s` 才强制；已过期则就绪即投递）。`list_target_projects` 只读默认回落保持不变。
- **上游热重载限制如实写入文档**：核实 `@getpaseo/plugin` 公开 `PluginServerContext`/`PluginLifecycleRegistration`/`PluginHooks` 只提供设置、RPC/订阅、provider/usage/worktree/tunnel/notifications 注册和按生命周期事件触发的钩子，没有插件启动时枚举在用会话并接管提示词、工具、订阅的入口。修正 REQ-01 过度承诺并列入已知限制：回合进行中热升级/热重载时新进程要到下一次提示词或工具刷新等生命周期事件才接管，接管前该回合不投递；`turn.before` 自动补登记仅覆盖新进程确实收到该事件的老主控会话，不修改宿主、不绕内部 API。
- **提示词预算未调高**：仅改 `shared/prompt.ts` 第 94 行原生工作区归档指引，同处旧措辞等字数压缩抵消：核心规则 `ORCHESTRATOR_CORE_RULES` 仍 15399 字符（UTF-8 33756→33812 字节）、基准渲染仍 15680 字符（34373→34429 字节），字数与既有上限（33812/34429 字节）均未突破；R50/207-B 精确基线未动。
- **测试先红后绿（旧生产代码零改动跑新断言）**：定向 9 个文件 245 项，旧代码 219 通过 / 26 失败（exit 1；失败覆盖 canonical id 解析与回报、自身短前缀/标题、报错已归档/未归档/复查失败/复查超预算、`force` 拒收、宿主窗口期拒绝回报、提示词新契约、设置 null/loading/invalid 门控与初始就绪重算；日志 `artifacts/self-check-240/logs-240-L/red-targeted-240L.log`）。实现后同命令 245/245 绿（`green-targeted-240L.log`）。末次改动后经统一测试调度器 `test-scheduler.mjs run --label 240-L-npm-test -- npm test`：单元 444/444、UI 结构 16/16、真实无头浏览器 `verify:ui` 10/10 全绿（`full-npm-test-scheduler.log`）。`npm run typecheck`、`npm run build:check`、`node scripts/check-host-compile.mjs --managed-install`、`node scripts/check-requirements.mjs`（active=10 retired=1 bindings=174）、`node scripts/check-docs.mjs`、`node scripts/check-log-sanitize.mjs`、`node scripts/sync-gates.mjs --check --repos cross-host-orchestrator`（0 violations）结果见报告 `artifacts/self-check-240/report-240-L.md`（不入 Git）。
- **旧断言调整逐条说明**（均为移除 `force` 与新增规范 id/就绪门控契约所必需，证据见报告）：① `tests/remote-archive-workspace.test.mjs` 旧 `force true cannot bypass the active-session refusal` 改为 strict schema 拒绝 `force` 任何取值；② 旧 `force true is passed through explicitly when the caller opts in` 改为即使直接向 execute 传原始 `force:true` 也只以 `{force:false}` 调用一次并回报 `forced:false`（防绕过纵深）；③ 旧 `force true with warnings still reports failure without retrying` 改为窗口期新出现运行中会话由宿主复核拒绝，校验 error/warnings/forced:false/诚实文本且不重试；④ 同文件 worktree warnings 用例补新文本断言、schema 用例改为 `force` 任意值被拒、描述用例改为固定非强制/宿主复核/非原子窗口；⑤ `tests/notification-delivery.test.mjs` 夹具增加可选 `getSettings` 注入并新增 4 条就绪门控用例，既有断言零改动；⑥ `tests/remote-archive-agent.test.mjs` 夹具按真实 handle 绑定 id 记录 refresh/archive 目标并扩展新用例，既有断言保留；⑦ `tests/cho01-redaction-adoption.test.mjs` agent 替身补齐真实载荷必有的规范 `id`，blocked 文本断言由旧 `force:true` 措辞改为由用户在界面决定且脱敏断言不削弱；⑧ `tests/remote-archive-prompt.test.mjs` 原生工作区措辞断言由旧“force 边界”改为不接受 force/固定非强制/宿主复核/非原子窗口/如实回报/不自动重试/用户界面决定，旧 `force` 关键词断言不再有效；其余未列旧断言保持不变。

## v0.7.8（2026-12-25）

### 派单 240-C（R93：调度提示词并行派单改为完整句子、补全 requirement/assignees 归属与验收唤醒固定顺序；仅本地 `dev` 提交，不推送、不发版、版本保持 `0.7.7`）

- **并行派单与多机防闲置**：`shared/prompt.ts` 第三节并行派单条改写为清楚的完整句子，保留全部既有约束——按 CPU、内存、磁盘和额度看余量，变慢先换盘或换机，无解才减并行，资源紧张时按需求顺序派；每会话只做一项；禁止自带全局锁；重型套件只走测试调度器，超限即回报；大需求先设计再并行，质控不减。新增：有可独立推进的需求且某主机有余量时，当轮就派给它；不同主机优先分担只读审查、核查和实测。
- **归属**：同一条写明派单须在 `labels` 写 `requirement=R编号`（多项逗号）；复用会话做另一条需求时旧标签不变，若需求工具支持 `assignees`，改在需求上登记该会话完整 `agentId`。
- **验收与唤醒顺序**：第八节第 3 条新增“独立小需求过审后立即单独发版，不等其他需求”；第九节第 3 条改为收到子会话结果后按固定顺序处理——先看哪条需求能立即发版、实测、关闭并汇报，再补派空出来的主机，最后才继续大需求。第九节第 2 条被结果投递打断后的恢复同步改为先按第 3 条处理，再回到被打断的任务，避免“回到原任务”与新优先顺序矛盾。
- **字数实测（Node v24.24.0）**：新增文字全部由同文件既有措辞精简（角色边界、核心原则、执行器引言、诊断、验收、等待、打断恢复与汇报）等字数抵消：并行派单条含 `- ` 151→253 字符（361→643 UTF-8 字节，UTF-16 char 与 Unicode 码点一致），核心规则 `ORCHESTRATOR_CORE_RULES` 15399→15399 字符（33766→33756 UTF-8 字节），基准渲染 `buildCrossHostPrompt` 15680→15680 字符（34383→34373 UTF-8 字节）。既有派单 166 的 5% 上限（剔除 R50 单行后 15096/15391 字符、33184/33831 字节）与 R50/207-B 精确基线（15092/15373 字符，总长 = 基线 + R50 单行）均未调高或放宽。
- **先红后绿**：`tests/requirement-order-prompt.test.mjs` 更新既有 R66/231-丙 断言为 240-C 批准稿并逐字锁定完整渲染文本（含 `- ` 253 字符 / 643 字节）、3 空格缩进、新要点顺序、`requirement=R编号` 标签、复用会话 `assignees` 登记完整 `agentId` 兜底、禁止自带全局锁与重型套件测试调度器；`tests/prompt-render.test.mjs` 新增“独立小需求过审后立即单独发版，不等其他需求”与“收到子会话结果后按固定顺序处理（含打断恢复服从同一顺序）”两条用例；`tests/prompt-boundary-207b.test.mjs` 追加新归属规则仍留在远程/非 dsh-orchestrator 作用域并行条内的对抗断言。旧提示词配新断言跑 `tests/requirement-order-prompt.test.mjs tests/prompt-render.test.mjs tests/prompt-boundary-207b.test.mjs tests/sync-collaboration.test.mjs tests/model-escalation.test.mjs tests/remote-archive-prompt.test.mjs tests/r50-subagent-card-rule.test.mjs tests/deepseek-order.test.mjs tests/server-hook.test.mjs`：134 项 128 通过 / 6 失败（红基线仅旧提示词缺新规则、旧条长或旧措辞不符，sync-collaboration 等其余用例保持绿）；实现后同命令 134/134 绿。
- **文档同步**：`REQUIREMENTS.md` 顶栏最后更新、REQ-10 标题/现状说明/验收项 1、4 与新增验收项 10–14、相关测试绑定与需求变更记录；`OVERVIEW.md` 现时态并行派单条目改写并新增 2026-12-25 日期记录。证据与完整门禁日志见 `artifacts/self-check-240/cho-240/`（不入 Git）。
- **末次改动后完整验证**：经统一测试调度器运行完整 `npm test` 通过——单元测试 421/421、UI 结构测试 16/16、真实无头浏览器 `verify:ui` 10/10；`npm run typecheck`、`npm run build:check`（宿主 0.22.4 编译 + UI 契约）、`node scripts/check-host-compile.mjs --managed-install`、`node scripts/check-requirements.mjs`（active=10 retired=1 bindings=147）、`node scripts/check-docs.mjs`、`node scripts/check-log-sanitize.mjs` 与 `node scripts/sync-gates.mjs --check --repos cross-host-orchestrator`（0 violations）全部通过。

## v0.7.7（2026-12-25）

### 派单 258-B（R76 终审共享脱敏母版同步；仅推 `origin/dev`，版本保持 `0.7.6`）

- 仅对 `cross-host-orchestrator` 执行 `node scripts/sync-gates.mjs --apply --repos` 同步终审母版 `shared/private-text-redaction.ts`（SHA-256 `8d87cd8229261e8ac6f418ca1302c677956d0cc1e108b0af4896ad2806face6a`，140098 字节），向量夹具 `tests/fixtures/path-redaction-vectors.json` 保持 560 条、SHA-256 `dcb110af…` 不变；终审母版修复 PIR JSON 转义 Windows 路径与 CCE `PGPASSWORD=` 截断两处回归。本仓仅共享模块变更（`+1429/-138`），生产代码与测试零改动，`typecheck`、`build:check`、定向脱敏/诊断测试与三项静态门禁均通过。

## v0.7.6（2026-12-25）

### 派单 231-丙（R88 配套：CHO 并行派单提示词合并压缩 + SELF-CHECK-SPEC 同步；仅推 `origin dev`，版本保持 `0.7.5`，不改 main/tag、不跑 release、不发版不装机不重载）

- **提示词**：`shared/prompt.ts` 第三节并行派单条按 `prompt-rewrite-231c.md` §1 合并改写为一条：`- 远程/非 dsh-orchestrator：并行不限，有余量即派不冲突任务，每会话一项；看CPU/内存/磁盘/额度，慢先换盘/换机，无解才减；资源紧按需求顺序；大需求先设计再并行，质控不减；labels写requirement=R编号（多项逗号）；禁自带全局锁；重型套件只走测试调度器，超限即回报。` 原 R66 要点逐项保留并压缩达标：不设同时进行数量上限→并行不限；有余量就继续并行派发互不冲突任务→有余量即派不冲突任务；每会话同刻一项→每会话一项；派发前按需看CPU、内存、磁盘和模型额度→看CPU/内存/磁盘/额度；变慢时先定位瓶颈（换盘、分到其他主机）→慢先换盘/换机；解决不了才减少并行→无解才减；资源不够按需求清单顺序→资源紧按需求顺序；质量门禁不减少→质控不减；作用域仍只限远程目标或非 dsh-orchestrator 管理的执行（与派单 207-B CHO-03 同义）。新增①派单 `labels` 写 `requirement=R编号`（多项逗号分隔），作为需求守卫识别执行会话归属的唯一来源；新增②禁自带全局锁，重型套件只走测试调度器，等待超限即回报主控。
- **字数实测（Node v24.24.0，含列表符号 `- ` 与 3 空格缩进语义）**：并行派单条 151→151 字符（增减 0，UTF-16 char 与 Unicode 码点一致；整行含 3 空格缩进 154→154 字符；UTF-8 407→361 字节，−46）；核心规则 `ORCHESTRATOR_CORE_RULES` 15399→15399 字符（33812→33766 字节，−46）；base 配置基准渲染 `buildCrossHostPrompt` 15680→15680 字符（34429→34383 字节，−46）；该条与提示词总字数均不增加（增减 0）。剔除 R50 单行的 15092/15373 字符基线与派单 166 的 5% 上限保持不变。
- **测试同步与先红后绿**：`tests/requirement-order-prompt.test.mjs` 既有 R66 断言由旧措辞更新为压缩后同义要点（仍断言并行规则只一条、每会话一项、逐个单路调用 `create_agent`、常规/难题升级理由口径、旧冲突句清零与既有长度基线）；新增派单 231-丙测试逐字锁定完整渲染文本及原 3 空格缩进，断言 `labels写requirement=R编号（多项逗号）`、`requirement=R编号` 键值写法、`禁自带全局锁`、`重型套件只走测试调度器，超限即回报`、三者先后顺序、无允许自带锁的相反表述、条长 ≤ 原 151 字且恰为 151、UTF-8 字节不增、核心规则与基准渲染总字数不增且字节只降不升。`tests/prompt-boundary-207b.test.mjs` 作用域描点随新措辞更新为 `远程/非 dsh-orchestrator：并行不限`，仍对全部渲染断言该条恰好一次、不声称适用于控制器本机 DSH；CHO-03 共注入边界与 CHO-04 0.22.4 口径断言均不削弱。旧提示词配新断言（红基线）两文件共 6 项 2 通过 / 4 失败（`artifacts/self-check-204/parallel-guard-231/cho-235/red-targeted-old-prompt.log`）→ 更新提示词后同命令 6/6 绿（`green-targeted-new-prompt.log`）。
- **文档与规范同步**：`REQUIREMENTS.md` 更新顶栏最后更新、REQ-10 标题/现状说明/验收项 1 与 4、增补验收项 6–9 与对应绑定、需求变更记录；`OVERVIEW.md` 更新现时态并行规则条目并新增日期记录（根 `CHANGELOG.md` `## Unreleased` 为唯一版本历史源，本次记录即本条目）；`SELF-CHECK-SPEC.md` 升 v2.3（生效日期 2026-12-24），在规则 9 第一个子项后增补「并行测试与调度」子项：重型套件（全量门禁、真实浏览器/真实进程套件）只经统一测试调度器排队，禁止在派单或提示词里自带全局锁；等待超限按专用退出码立即停手并回报主控，不原地空等；不引用已退役旧锁名，历史发版记录与历史日志中的旧锁事实不改写不删除。末次改动后 `npm run typecheck`、`npm run build:check`、`node scripts/check-host-compile.mjs --managed-install`、`npm test`、`node scripts/check-requirements.mjs`、`node scripts/check-docs.mjs`、`node scripts/check-log-sanitize.mjs` 与 `node scripts/sync-gates.mjs --check --repos cross-host-orchestrator`（0 violations）全部通过（本仓 `package.json` 未声明 `check:requirements`/`check:docs`/`check:log-sanitize` 三个 npm 别名，原样运行 `npm run` 只报 Missing script、不执行门禁，故三条静态门禁按仓内实际脚本以 `node scripts/...` 运行，失败尝试与通过日志均保留）；证据与门禁日志见 `artifacts/self-check-204/parallel-guard-231/cho-235/`（不入 Git）。

### 派单 228-C（228-M 母版精准同步、PEM 私钥整块脱敏回归；仅推 `origin dev`，版本保持 `0.7.5`，不改 main/tag、不跑 release、不装机）

- 经 `node scripts/sync-gates.mjs --apply --repos remote-workspaces-sidebar,cross-host-orchestrator,dsh-orchestrator` 仅同步三仓；本仓 `shared/private-text-redaction.ts`（SHA-256 `13a1fb26…`）与 `tests/fixtures/path-redaction-vectors.json`（487 条，SHA-256 `a494b1f3…`）逐字节对齐 228-M 母版；**当前状态向量计数 487 条**（原 475 条及更早历史条目数字保持原样）。228-M 在凭据阶段统一线性整块遮罩标准 PEM 私钥（`PRIVATE KEY`/RSA/EC/DSA/OPENSSH/ENCRYPTED 及 PGP PRIVATE KEY BLOCK，含 <32 字短末行；未闭合截断态 fail-closed；证书/公钥不误伤）；本仓 `server/sanitize.ts` 仍只经共享模块并使用 `<REDACTED>` 占位、严格 ≤200 字，生产代码零改动、无业务文本误伤。
- `tests/fix-215b-email-boundary.test.mjs` 追加一条 228-M 强回归：合成假 PEM 闭合多行、闭合 RSA CRLF、未闭合截断 RSA 经 `sanitizeErrorText`（Error/string）与 `sanitizeArchiveWarning`（message 与递归 params/嵌套数组对象）精确断言单个 `<REDACTED>` 占位符、换行原样、周围诊断与 count/flag 结构保留、零头尾/体/短末行残留并幂等。既有测试期望零变更，无需适配旧断言；旧副本红基线 9/10（新增 1 条红）→ 同步后定向 10/10 绿；REQ-07 新增验收项 13 与一条绑定；全套门禁经 `suite-lock.mjs` 串行执行通过；证据与门禁日志见 `artifacts/self-check-204/fix-228c/`（不入 Git）。

### 派单 224-C（224-M 正式母版续同步、默认遮蔽收紧回归；仅推 `origin dev`，版本保持 `0.7.5`，不改 main/tag、不跑 release、不装机）

- 经 `node scripts/sync-gates.mjs --apply --repos session-workbench,remote-workspaces-sidebar,cross-host-orchestrator,dsh-orchestrator,paseo-island-reporter` 仅同步本批五仓；本仓 `shared/private-text-redaction.ts`（SHA-256 `615c3dcf…`）与 `tests/fixtures/path-redaction-vectors.json`（475 条，SHA-256 `728c3557…`）逐字节对齐 224-M 正式母版；**当前状态向量计数 475 条**（原 444 条及更早历史条目数字保持原样）。224-M 将邮箱脱敏改为默认遮蔽、仅保留三类整域名例外（80 项未委派资源扩展名；数字密度资源名；预发布标识均为纯数字/字母数字混合/14 个未委派预发布词的完整版本号），并新增 `emailPlaceholder` 回调能力；本仓 `server/sanitize.ts` 仍只经共享模块并使用默认字符串占位符 `<REDACTED_EMAIL>`，无生产代码改动。
- `tests/fix-215b-email-boundary.test.mjs` 追加两条 224-M 强回归，经真实生产出口 `sanitizeErrorText`（Error/string）与 `sanitizeArchiveWarning`（message 与递归 params）精确断言并幂等：混写变音符 IDN `alice@example.vermögensberater`、版本前缀真实 TLD `alice@v1.2.3-rc.example.com`、预发布词表外真实 TLD `pkg@1.2.3-rc.dev`/`pkg@1.2.3-rc.next`、`alice@v1.2.3-rc.example.zip` 与数字尾标签 `alice@example.com1`/`co1m`/`com2024年` 整封遮为 `<REDACTED_EMAIL>` 并保留外部标点、词缀与正文「年」；完整版本 `pkg@2.0.0-beta.1`/`pkg@1.3.0-rc`、资源扩展名 `report@example.docx`/`icon@example.woff2`、数字密度资源名 `clip@2x.mov`/`data@2x.map`、非地址令牌 `pkg@1.2.3`/`actions/checkout@v4.1.1`/`left-pad@1.3.0-rc` 及非邮箱形态 `alice@example.c`/`alice@example.com1.2` 原样保留。既有测试期望零变更；REQ-07 新增验收项 12 与两条测试绑定；全套门禁经 `suite-lock.mjs` 串行执行通过；先例收紧均为 224-M 契约明示，无业务日志误伤；证据与门禁日志见 `artifacts/self-check-204/fix-224c/`（不入 Git）。

### 派单 220-B 阶段二（220-M 定稿母版同步与五类边界回归；仅推 `origin dev`，版本保持 `0.7.5`，不改 main/tag、不跑 release、不装机）

- 经 `node scripts/sync-gates.mjs --apply --repos session-workbench,paseo-island-reporter,remote-workspaces-sidebar,cross-host-orchestrator,dsh-orchestrator` 仅同步本批五仓；本仓 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）与 `tests/fixtures/path-redaction-vectors.json`（444 条，SHA-256 `a711ddcb…`）逐字节对齐定稿 220-M 母版；**当前状态向量计数 444 条**（215/217/218 历史条目数字保持原样）。
- `tests/fix-215b-email-boundary.test.mjs` 追加两条 220-M 强回归，经真实生产出口 `sanitizeErrorText`（Error/string）与 `sanitizeArchiveWarning`（message/递归 params）精确断言并幂等：引号内含 @ 的 `"alice@example.com"@example.org` 整封遮为 `<REDACTED_EMAIL>`（不再泄露 `@example.org`）；域字面量 `user@[192.168.1.1]` 整封遮蔽；新增已委派中文 TLD `alice@example.网站优化` → `<REDACTED_EMAIL>优化` 保留尾词「优化」；真实 `.mov` 后缀 `alice@example.mov` 遮蔽；资源名 `clip@2x.mov` 原样保留不误遮。旧副本红基线 5/7（新增两条全红）→ 同步后定向 7/7 绿。REQ-07 新增验收项 11 与两条测试绑定；全套门禁经 `suite-lock.mjs` 串行执行通过；先红后绿证据与门禁日志见 `artifacts/self-check-204/fix-220b/stage2/`（不入 Git）。

### 派单 220-B（阶段一：219-Z1-03/05 测试清理与文档更正；仅推 `origin dev`，版本保持 `0.7.5`；阶段一按要求不提交、不推送、不跑全套门禁）

- **219-Z1-03 测试夹具自清理**：`tests/sync-collaboration.test.mjs` 新增 `afterEach`，每个用例结束只清理自己创建的那个 `%TEMP%` 下 `sync-test-*` 目录：`await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })` 后用 `assert.rejects(stat(dir), error.code === "ENOENT")` 确认目录确已消失；删除抛错或目录残留都会令该用例失败，绝不吞错。旧代码红基线：`node --test tests/sync-collaboration.test.mjs` 13/13 通过但 `%TEMP%` 新增恰 13 个 `sync-test-*` 目录（历史 2300→2313，精确清单见 `artifacts/self-check-204/fix-220b/red-run-new-dirs.json`）；修复后同命令 13/13 通过、exit 0，运行前后快照新增/消失均 0，`sync-test-*` 仍 2300。负向验证（仅在日志目录副本注入 `rm` 确定性拒绝）13/13 全红、exit 1，失败均为清理错误。红基线与负向验证自建的目录均按各自精确清单清理；历史约 2300 个 `sync-test-*` 目录一律未删除。同类横扫确认本仓其余含 `mkdtemp`/`tmpdir()` 的测试夹具在 `t.after` 中 `await rm`，无其他泄漏或有意保留的 `%TEMP%` 证据目录。证据见 `artifacts/self-check-204/fix-220b/`（不入 Git）。
- **219-Z1-05 历史计数更正**：按 `HEAD^` 原文把 `CHANGELOG.md` 派单 215-B 条与 `REQUIREMENTS.md` REQ-07 验收项 9、需求变更记录派单 215-B 条目中的向量数由 353 恢复为当时真实的 292；218-B/217-M 历史条目保持 353（派单 220-B 阶段二已同步 220-M 定稿母版，当前状态向量为 444 条）。
- **需求档案结构（220-B 补充）**：`REQUIREMENTS.md` 中误置在 `## 需求变更记录` 标题之前的 218-B 变更记录移回标题之后，REQ-07 第 10 条编号验收项移回 `- 验证级别` 之前；只移动整行、不改写任何内容，移动前后每文件物理行排序多重集完全相等；`check-requirements` 与 `check-docs` 复跑 PASS。

### 派单 218-B：阶段二终轮收敛 B 批——续同步 217-M 共享脱敏母版 + 连字符后缀/IDN/atext/引号本地部/CJK 尾词强回归（EMAIL-01；仅推 `origin dev`，版本保持 `0.7.5`）

- 经 `node scripts/sync-gates.mjs --apply --repos cross-host-orchestrator` 将 `shared/private-text-redaction.ts`（SHA-256 `dbf9a776…`）与 `tests/fixtures/path-redaction-vectors.json`（353 条向量）同步为 217-M 根治版；`server/sanitize.ts` 未改配置（`mode:"all"` + `redactEmails:true` + `<REDACTED_EMAIL>` + 严格 ≤200），不新增本地正则。
- `tests/fix-215b-email-boundary.test.mjs` 追加两条 218-B 强回归：`sanitizeErrorText`（Error/字符串）与 `sanitizeArchiveWarning` 的 `message`/递归 `params` 对 `SMTP rejected alice@example.com-please` → `SMTP rejected <REDACTED_EMAIL>-please`、`alice@example.中国`/`alice&bob@example.com`/`"alice ops"@example.com` → `<REDACTED_EMAIL>`、`联系 alice@例子.公司失败` → `联系 <REDACTED_EMAIL>失败` 精确断言（保留尾词「失败」，结构字段 count/flag 原样）；`icon@2x.webp`、`left-pad@1.3.0-rc` 及句内形态原样可读不误遮。先红后绿证据与全套门禁日志见 `artifacts/self-check-204/fix-218b/`（不入 Git）。

### 派单 215-B：同步 213-M 共享脱敏母版 + 句末标点邮箱与 200 字边界强回归（EMAIL-01 / Z2-211-01/02/06；仅推 `origin dev`，版本保持 `0.7.5`）

- 经 `node scripts/sync-gates.mjs --apply --repos cross-host-orchestrator` 将 `shared/private-text-redaction.ts` 与 `tests/fixtures/path-redaction-vectors.json`（292 条向量）同步为 213-M 根治版；本仓诊断唯一门面 `server/sanitize.ts` 未改配置（`mode:"all"` + `redactEmails:true` + `<REDACTED_EMAIL>` + 严格 ≤200），不新增任何本地邮箱正则。
- 新增 `tests/fix-215b-email-boundary.test.mjs`：`sanitizeErrorText(new Error("SMTP rejected alice@example.com."))` 精确输出 `SMTP rejected <REDACTED_EMAIL>.`（保留句末句点），`sanitizeArchiveWarning` 的 `message` 与递归 `params`/嵌套对象/数组字符串同样整封遮蔽 `alice@example.com.`/`bob@example.com.` 且保留结构字段；对 `sanitizeErrorText`、`sanitizeArchiveWarning.message`、`params.detail`、嵌套 `summary`、数组项分别扫描 0–220 字前缀，断言输出严格 ≤200、末尾截断时仍零 `alice`/`example`/`@example` 明文或片段泄漏（红基线在旧共享母版上三个测试全部失败，修后全绿）。证据 `artifacts/self-check-204/fix-215b/`（不入 Git）。

### 派单 207-B：阶段二集中根治（CHO-01/02/03/04/05 + X-01 + 邮箱脱敏横扫；仅推 `origin dev`，版本号保持已发布 `0.7.5`，不改 main、不打 tag、不装机）

- **CHO-01（必修）`list_target_projects` 漏列活跃后台工作区**：真实 Paseo 0.22.4 宿主 `workspace-directory` 默认过滤 `background: true` 工作区，`server/target-projects-tool.ts` 的分页 `workspaces.list` 现显式传 `includeBackground: true`，保留分页、预算、取消与 projectless 上游边界。先改忠实替身 `tests/target-projects-tool.test.mjs#makeApi` 按真实规则默认过滤 background（仅显式请求时返回）并加本机+远端活跃后台工作区回归：旧代码 39 项中 1 红（漏列 `ws-bg`，`artifacts/self-check-204/fix-207b/logs/cho01-red-unit.log`）→ 修复后 39/39 绿（`cho01-green-unit.log`）。
- **CHO-02（建议）`archive_remote_workspace` 不可达的 `archivedAt` 分支**：按真实 0.22.4 公开 SDK 契约（`workspace.refresh()` 只查活跃列表，已归档/缺失均为 `null`；协议描述符只有 `archivingAt`，无 `archivedAt`）删除不可达的“已归档幂等成功”分支与类型加宽；`refresh` 返回空时以 `isError: true` + `structuredContent { ok:false, reason:"missing_or_archived", serverId, hostLabel, workspaceId }` 清晰回报“不在活跃列表、可能不存在或已归档、无法区分”，绝不误报成功或自动重发归档。忠实测试替身以 `workspace: null`（真实返回）替代伪造 `archivedAt`；同步工具描述与 `REQUIREMENTS.md` REQ-07。旧代码红：`artifacts/self-check-204/fix-207b/logs/cho02-red-unit.log`（缺结构化 not-active 结果）→ 修复后 `cho02-green-unit.log` 25/25 绿。
- **CHO-03（建议）共注入本机/远程边界**：`shared/prompt.ts` 第三节引言与并行规则精炼限定——`create_agent` 派单与“不设同时进行数量上限”规则只适用于远程目标或非 `dsh-orchestrator` 管理的执行；控制器本机用 DSH 时交本机 `dsh_dispatch`/`dsh_followup` 及其真实程序并发预算管理，消除与 dsh-orchestrator 共注入时绕开作业记账/与程序并发预算冲突的矛盾。新增 `tests/prompt-boundary-207b.test.mjs` 对抗断言并绑定 REQ-10。
- **CHO-04（可选）0.22.4 权限口径**：`shared/prompt.ts` 将过时的“Paseo 0.22.2 公开 SDK 尚未覆盖远程审批”改为真实口径——0.22.4 公开 SDK 已提供 `respondToPermission`，但本插件当前未暴露远程审批工具，仍走 CLI 回退；单独中断与模式切换公开句柄仍未覆盖，CLI 命令与 `--host` 约束保留。同步 `REQUIREMENTS.md` REQ-07/08/10 现时态与测试绑定。
- **提示词长度护栏**：不放松既有 5% 上限（`tests/model-escalation.test.mjs` 原基线/上限 15096 字符、33184 字节不变）；通过压缩第三节引言冗余措辞抵消新增内容，剔除 R50 单行后 `ORCHESTRATOR_CORE_RULES` 15092 字符（33052 字节）、基准渲染 15373 字符，较 v0.7.3 仅净增派单 207-B 获批的 59 字，仍低于 15096/15391 字符上限；并行规则正文 149 字（≤150）。`tests/requirement-order-prompt.test.mjs` 同步为获批实测基线 +59，其余 `prompt-render`/`model-escalation`/`remote-archive-prompt`/`deepseek-order`/`r50-subagent-card-rule`/`server-hook` 全部保持绿（`artifacts/self-check-204/fix-207b/logs/cho03-04-green-unit.log`）。
- **CHO-05 / X-01**：修正已发布 `v0.7.5` 的 CHANGELOG 标题中“待验收发版、不改版本号”的残留为历史事实说明；`paseo-plugin.json` 的 `requirements.paseo` 由 `>=0.22.2` 抬升至 `>=0.22.4`（与共享母版一致），`tests/sdk-pin.test.mjs` 同步锁定；经 `node scripts/sync-gates.mjs --apply --repos cross-host-orchestrator` 同步门禁模板。版本号保持 `0.7.5`，仅推 `origin dev`。
- **邮箱脱敏横扫**：全仓诊断出口唯一经 `server/sanitize.ts`（`describeError`/`redactSecrets`/`redactEmails`/`sanitizeErrorText`/`sanitizeArchiveWarning` 递归 message+params）委托共享模块并启用 `redactEmails: true` → `<REDACTED_EMAIL>`，无裸 `console`/直写出口旁路；`tests/sanitize.test.mjs` 新增“CHO-05 / 207-B email sweep”断言覆盖全部漏斗、结构化告警嵌套字段与 200 字截断边界，普通邮箱无明文/局部泄漏（13/13 绿）。全部完整门禁与真实浏览器日志见 `artifacts/self-check-204/fix-207b/logs/`。

### v0.7.5（2026-12-24）

#### 派单 188 / R50 配套（主控提示词待确认卡片分工硬约束 + Paseo 0.22.4 SDK 对齐；开发提交当时未发版，随后由派单 192 发布 v0.7.5，保留历史事实）

- 提示词（新增 REQ-11）：`shared/prompt.ts` 第五节「分工与子 agent」新增第 6 条「待确认卡片分工（硬性约束）」单行 306 字符——**严禁子会话直接向用户弹出待确认卡片**（服务端已程序级硬拦截，子会话调用必被拒）；执行会话/子会话遇到需要拍板、补充信息或歧义的问题，一律停手向父会话/主控汇报；主控收到上报后，属于权限和事实范围内能自行判断的直接代答推进，确需用户拍板的再由主控在**顶层主会话**调用确认卡片工具 `request_user_choices`（统一进入「待确认 · N」胶囊，单选/多选/纯问答合一）；发卡后若有不依赖用户回复的其他任务可继续并行推进，无需干等；用户已在聊天直接答复或问题过时，调用 `resolve_user_choices` 按 `cardId` 撤回。工具名与子会话程序级硬拦截按 `session-workbench` R50 分支 `origin/feat/r50-pending-choices-capsule` `99b1088`（`shared/choices.ts`、`server/choices/agent-tools.ts`）只读核验；本仓只注入提示词规则，不改运行时、工具、设置。
- SDK 对齐：`package.json` devDependency `@getpaseo/plugin` 由 `0.22.3` 精确升至 `0.22.4`，`npm install --no-audit --no-fund` 同步 `package-lock.json`，仅 `@getpaseo/{plugin,client,protocol,relay}` 四个包的版本/解析地址/完整性及根声明变化（4 packages changed，无其他依赖漂移，不引入 `zod-aot`）；插件自身 `version` 保持 `0.7.4`，`paseo-plugin.json.requirements.paseo` 保持 `>=0.22.2`。与 0.22.3 实测对比：`@getpaseo/plugin` 仅 `dist/server/lifecycle.d.ts`（`PluginCommandRunRequest.purpose` 新增 `"port"` 及 `command`/`wrap` 注释）与包版本变化，运行时 JS 未变，本仓不消费该命令运行钩子；`@getpaseo/client`、`@getpaseo/protocol`、`@getpaseo/relay` 的上游变化不被本仓源码直接导入。本机宿主 `D:\software\Paseo\resources\app.asar` 内 `@getpaseo/server` 实测 `0.22.4`。
- 长度实测（Node v24.24.0，对照 v0.7.4 旧提示词）：核心规则 `ORCHESTRATOR_CORE_RULES` 15033→15340 字符（+307，+2.042%）、33019→33779 UTF-8 字节（+760，+2.302%）；基准 `buildCrossHostPrompt` 15314→15621 字符（+307，+2.005%）、33636→34396 字节（+760，+2.260%）；新增规则 306 字符 / 759 字节 + 换行。既有 R66 长度回归改为「剔除派单 188 唯一获批的 R50 规则单行后不超过 v0.7.3 实测 15033/15314，且总长度恰为基线加该单行」；既有派单 166 的 5% 上限回归改为只对剔除 R50 单行后的既有文本计量，旧基线 14377/31603/14658/32220 与上限 15096/33184/15391/33831 不变，不借新规则放宽旧文本上限。
- 测试与证据：新增 `tests/r50-subagent-card-rule.test.mjs` 6 条（第五节唯一规则行与全部渲染、硬禁子会话发卡与程序级硬拦截、子会话停手上报与主控分层处置、顶层主会话 `request_user_choices` 与三合一胶囊、发卡后并行推进与 `resolve_user_choices` 按 `cardId` 撤回、真实 `agent.open.before` 注入）与 `tests/sdk-pin.test.mjs` 3 条（package pin/版本边界、lock 四包与无 `zod-aot`、实际安装版本）。先红后绿：旧代码（`fb41e49` + 旧提示词 + SDK `0.22.3`）上 9 项全红（`artifacts/self-check-133/fix-188/red-cho-r50.log`）→ 实现后新增 9/9 绿，新增+长度+prompt-render+server-hook+model-escalation 目标套件 103/103 绿（`green-targeted-cho-r50.log`）。本提交同步 `REQUIREMENTS.md`（新增 REQ-11、更新绑定标题与最后更新）、`OVERVIEW.md`（现时态 R50 与 SDK 0.22.4 条目及当日历史）和本文件顶部 `### Unreleased`；根 `CHANGELOG.md` 是唯一版本历史源，`check-docs` 硬门禁禁止 `OVERVIEW.md` 保留 Unreleased 标题，故 Unreleased 标题只追加于根 CHANGELOG。证据与门禁日志均在 Git 外 `artifacts/self-check-133/fix-188/`，不入库。

- 发版补记（派单 192）：主控批准修正 `tests/sdk-pin.test.mjs`，不再把插件版本硬编码为 `0.7.4`，改为断言 `package.json.version`、`package-lock.json.version`、`package-lock.json.packages[""].version` 彼此相等且为合法稳定 semver，并与 `paseo-plugin.json` 描述前缀 `v<version> ·` 一致；`@getpaseo/plugin` 与传递四包精确 `0.22.4`、解析地址/完整性、仅四包、无 `zod-aot`、`requirements.paseo >=0.22.2` 与实际安装版本断言全部保留。修正单独提交并普通推送 `origin/feat/r50-subagent-card-rule`；发版提交上复测 `tests/sdk-pin.test.mjs` 与 `check-docs` 全绿后由原版 `release.mjs 0.7.5` 生成提交并 `git push --atomic origin refs/heads/dev refs/heads/main refs/tags/v0.7.5` 普通原子推送，不安装任何主机。证据见 `artifacts/self-check-133/fix-188/`（不入 Git）。

## v0.7.4（2026-12-23）

### 派单 169 乙 / R66（仅提示词：跨主机派单并行与瓶颈规则；基于 v0.7.3 发布版，分支 feat/requirement-order，不改版本号、不发版、不含合并动作）

- 新增 REQ-10。`shared/prompt.ts` 第三节新增一条并行规则：不设同时进行数量上限，有余量就继续并行派发互不冲突任务（每会话同刻一项）；派发前按需看 CPU、内存、磁盘和模型额度，变慢时先定位瓶颈（换盘、分到其他主机），解决不了才减少并行；资源不够按需求清单顺序；大需求先设计再并行，质量门禁不减少。新规则正文 118 字（约 150 字内）。
- 合并/删除冲突旧句：原“派单前先排关键路径：相互独立的子任务…不串在同一会话里”前缀与“互不修改同一文件的独立任务可多会话并行（可跨主机）”整句被新规则取代；同一子项后半的派单理由口径保留为“理由只解释为何选该推理等级，不写模型自选/更强/更快/擅长；难题升级写明换模型原因。”；第四节删除“不要在同一回合并发建多路，以免争用中继链路”冲突尾句，保留逐个单路调用 `create_agent`、等上一个返回后再建下一个的 API 调用串行契约。
- 长度：v0.7.3（`7dd15d4`）派单前实测 `ORCHESTRATOR_CORE_RULES` 15033 字符、基准 `buildCrossHostPrompt` 15314 字符；改后核心规则 15033 字符、基准渲染 15314 字符，总长度不增加（新规则与保留句、删除句净变化为 0）。仅改提示词、测试、需求/概览/变更记录；不改运行时、工具、settings、依赖、版本号，不触碰 dsh 或其他仓库工作树。
- 测试与证据：新增 `tests/requirement-order-prompt.test.mjs` 3 条（并行规则全部要点与所在章节/仅一条/正文长度；旧冲突句删除且保留非冲突约束与理由口径；核心与基准渲染长度不超过 v0.7.3 实测）。旧 v0.7.3 提示词上红基线 `artifacts/self-check-133/fix-169/logs/cho-r66-red.log`（3 项 1 通过 / 2 失败）→ 实现后 `cho-r66-green.log` 3/3 绿。完整门禁与最终结果见 `artifacts/self-check-133/fix-169/report-169.md`（均不入 Git）。

## v0.7.3（2026-12-23）

### 派单 166 乙（仅提示词：DSH 默认 DeepSeek 与难题升级链最新 qwen max→标准 Gemini Neon；仅本地分支，不提交不推送不发版，不改版本号）

- 需求：新增 REQ-09 并修订 REQ-08（REQ-08 由「固定 DeepSeek、返工只提推理等级、最高档仍不达标汇报或评估 Antigravity」改为「默认实时目录最新 DeepSeek、AI 只选推理等级；唯一例外是第四节第 3 条难题升级与用户当次指定模型」）。本仓仅改主控提示词 `shared/prompt.ts` 及需求/测试/文档，不改运行时、工具、设置，不触碰 `dsh-orchestrator` 或任何其他仓库/工作树。
- `shared/prompt.ts`：① 第三节第 1 条 DSH 默认使用目标主机实时目录中的 DeepSeek（多版本取最新），AI 默认只决定推理等级、不自行选择或改选模型；调用契约默认选实时条目中的 DeepSeek，仅第四节第 3 条难题升级可改用 qwen max，用户当次指定其他模型时按指定执行。② 第四节第 3 条重写为：DeepSeek 未到最高档先提高推理等级（`thinkingOptionId`）；最高档连续两轮仍没完成主体时，主控先检查派单是否过大、设计是否不够细，写交接、**先归档旧会话再建新会话**并细化派单，新会话可改用目标主机实时目录最新的 qwen max（独立片段 `qwen<版本>-max`，允许供应商/路径前缀与日期后缀，大小写不敏感，不误认 `qwen-plus`/`notqwen4-max`/`qwen4-maxi`，多版本同一比较器取最新，不写死日期名；用 `paseo provider models dsh-managed --json` 实时核实条目，`provider` 传 `dsh-managed/["<供应商>","<模型名>"]`，`thinkingOptionId` 只从该模型实际声明的 `thinkingOptions` 选并显式传入，契约同 DeepSeek）；千问选用即钉定同型号，返工两轮仍不达标或不可用（目录无此型号、全部供应商失败）按第 2 条转 `antigravity/gemini-4-neon`（标准 Gemini Neon），仍不行按第 2 条向用户汇报，不再升级第三个 DSH 模型；AI 不得自由选模型，GLM 不进入升级链；提示词用「可改用」表述，不声称程序强制或自动升级。③ 第四节第 1 条限定仅指供应商故障：DeepSeek 供应商耗尽/403/熔断不可用不触发千问升级，仍只做同一 DeepSeek 模型换供应商、全失败降级 Antigravity；升级千问后遇供应商故障先换其他供应商的同一千问型号（原会话返工仍钉定同型号），全部供应商失败转 Gemini Neon，不再换其他 DSH 模型。第 2 条降级触发同步千问不可用/全部供应商失败/返工两轮不达标。④ 第三节第 2 条 Antigravity 触发条件、第 3 条新建会话不可复用触发、第 5 条被替换会话的归档顺序（难题升级为例外，其余仍在确认新会话已读交接并续做后归档旧会话）同步；第五节第 5 条各层子 agent 继承默认最新 DeepSeek、仅按第四节第 3 条升级最新 qwen max、以及 DeepSeek 或千问不可用/失败的 Antigravity 降级且仍硬锁标准 Gemini Neon；第六节第 1 条派单写明常规理由只解释等级、升级或用户指定时写明实际模型/档位、来源原会话及换模型原因，第 2 条登记表记录换模型原因并在任务结束时补结果（是否完成、返工轮数，供评估默认模型）。删除「返工不更换 DSH 模型」「已是最高档仍不达标→汇报或评估切 Antigravity」等全部相反/过时表述。⑤ 两仓共用分级文字 `DSH_SCHEDULING_THINKING_TIERS` 未改，实际导出与全部渲染的 SHA-256 仍为 `ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e`。
- 长度（Node v24.24.0，基线 `6f8029f`）：核心规则 `ORCHESTRATOR_CORE_RULES` 14377→15033 字符（+656，+4.563%）、31603→33029 UTF-8 字节（+1426，+4.512%），119→123 行；默认带环境块完整渲染提示词 14658→15314 字符（+656，+4.475%）、32220→33646 字节（+1426，+4.426%）。测试锁定核心规则与完整渲染的字符数、字节数增长均不超过改前基线的 5%（上限 15096 字符 / 33184 字节与 15391 字符 / 33831 字节）。
- 测试与证据：新增 `tests/model-escalation.test.mjs` 11 条（新顺序、默认与唯一例外、三档触发/归档重建/细化派单、被替换会话与新建触发同步、qwen max 识别与调用契约、千问钉定/转 Gemini Neon/不再升级第三 DSH/不推荐 GLM、供应商故障不触发升级、第五/六节与登记表、全部渲染无相反表述、共用分级文字哈希不变、长度上限），更新 `tests/prompt-render.test.mjs` 3 条 R51 标题/断言并加强第 5 节传播测试。先红后绿：旧实现上目标套件 73 项 59 通过 / 14 失败（`artifacts/self-check-133/fix-166/cross/red-targeted-old-prompt.log`；共用哈希用例在旧实现按预期保持通过），实现后同套件 73/73 通过（`green-targeted-final-prompt.log`）。证据目录 `artifacts/self-check-133/fix-166/cross/`（均不入 Git）；不改版本号、不提交、不推送、不发版。

## v0.7.2（2026-12-23）

### 派单 154-A 发版前提（@getpaseo/* 精确对齐 0.22.3，依赖对齐单独提交）

- 本机开发/发版宿主已是 Paseo 0.22.3，`check-host-compile` 要求依赖与宿主一致；本仓原精确钉 `0.22.2` 无法通过 `release.mjs`。`package.json` 已有的 `@getpaseo/plugin` 精确升至 `0.22.3`，经 `npm install --no-audit --no-fund` 更新 `package-lock.json`：仅 `@getpaseo/plugin` 及传递 `@getpaseo/client`、`@getpaseo/protocol`、`@getpaseo/relay` 四个包的版本/解析地址/完整性变化（4 packages changed），无其他依赖漂移。两版接口逐字节相同；`requirements.paseo` 保持 `>=0.22.2`；不改 `scripts/` 母版、不改版本号、不在此提交发版。同步 `OVERVIEW.md` 当前 SDK 版本与 `REQUIREMENTS.md` 现时态公开契约版本，历史记录中的 0.22.2 保留。

### 派单 154-A（F-154A-01/F-154A-02：拆分两仓共用分级文字与派发入口省略语义，仅推 dev 不发版）

- F-154A-01 根治（只动提示词、常量、注释、需求档案与测试，不改运行时）：① `shared/prompt.ts` 新增两仓唯一共用分级文字常量 `DSH_SCHEDULING_THINKING_TIERS`（与 dsh `shared/settings.ts` 的 `SCHEDULING_THINKING_TIERS` 逐字相同，固定 SHA-256 `ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e`）并渲染进核心规则/完整提示词/缺省工具变体；「必须显式传 `thinkingOptionId`，不得省略或传 `auto`」独立成句且仅适用于本插件 `create_agent` 手动会话派单；「逐字一致」只修饰共用分级文字。② 「通过 dsh_dispatch 派发时省略则默认 high。」是 dsh 派发入口专属语义，不进入 CHO 渲染、dsh_followup 或返工文字。③ 两仓测试均对实际导出常量/实际渲染文字算 SHA-256 并比对固定值，不再自抄文案；新增断言 CHO 全部渲染不含 `省略时默认 high`、DSH 返工文字不含该措辞。先红后绿：旧实现上 CHO `prompt-render`+`deepseek-order` 62 项中 3 红，DSH 相关 50 项中 6 红、`server-entry` 目标用例 1 红；修复后 CHO 62/62、DSH 67/67 与 `server-entry` 目标用例绿。
- F-154A-02 同类消除：dsh 提示词第 6、7 条及 `dsh_dispatch` 描述把本机调度约束限定为经 `dsh_dispatch` 派发的本机任务（含其返工）；会话同时带跨主机主控规则时，用 `create_agent` 派往其他主机的 `dsh-managed` 会话及其推理等级、全部耗尽后的降级均按跨主机主控规则执行；新增回归锁定作用域且不写死禁用的 `dsh_followup` 工具名。证据 `artifacts/self-check-133/fix-154/evidence-a/`（不入 Git）。

### 派单 149（共享脱敏母版定稿同步，仅推 dev 不发版）

- 经 `sync-gates --apply --repos cross-host-orchestrator` 同步 `shared/private-text-redaction.ts`，定稿母版 SHA-256 `58e29410020bb707c3520ad3de4133b705f53e6b9eb8b01a5d458bf0d485d653`；新增导出 `isSensitiveKeyName`、中文凭据标签（密码/口令/密钥/令牌）与 `credential`/`credentials` 敏感词尾规则；只同步共享产物，无本仓业务代码改动。 CHO 诊断脱敏出口继续委托该模块，全量门禁通过（typecheck/build:check/npm test/check-requirements/check-docs/check-log-sanitize/sync-gates --check）。

### 派单 144-M（CHO01：诊断脱敏接入舰队共享模块，仅推 dev 不发版）

- CHO01 根治：`server/sanitize.ts` 删除仓库自带的路径/凭据/邮箱正则，改为委托舰队唯一共享脱敏模块 `shared/private-text-redaction.ts`（经 `sync-gates --apply --repos cross-host-orchestrator` 同步，模板 SHA-256 与 `fix-144/shared-ready.md` 一致）。全部字符串出口统一共享全漏斗：`describeError`、`redactSecrets`、`redactEmails`（兼容别名）、`sanitizeErrorText`、`sanitizeArchiveWarning` 的 message 与递归 params 字符串；mode `all` 遮罩全部绝对路径（POSIX cage/Linux `/home`、`/Users`、`/opt`、`/srv`、`/var`、`/tmp`、`file:/…`、撇号/空格路径、Windows 盘符/UNC）、凭据与邮箱，保留占位 `<REDACTED>`、`<REDACTED_EMAIL>`、`[路径已隐藏]`；`sanitizeArchiveWarning` 保留递归深度 4（`[truncated]`）、环引用 `[circular]`、非字符串结构字段与功能字段透传。
- 截断契约收紧：共享模块先脱敏后截断且 `…` 计入上限，所有受限出口严格 ≤200 字（原 `slice(0,200)+…` 的 201 字输出不再出现）；归档失败、主机离线/目录读取失败、worktree 有未提交改动等提示脱敏后仍保留可读原因。功能字段 `rootPath`、`cwd`、`projectId`/`workspaceId`、`agentId`、`serverId`/`hostLabel`、`archivedAt`、`previousStatus`、`code`/`plugin` 等原样返回，供主控定位工作区与归档会话。不改提示词、归档守卫与投递逻辑；`notification-delivery` 失败日志节流与格式保持不变。
- 测试：新增 `tests/cho01-redaction-adoption.test.mjs` 6 条（Windows/POSIX 路径四出口、archive warning 嵌套/深度/占位、严格 200 截断与跨边界秘密、cage/Linux POSIX 全形态、功能字段锁定、真实工具出口离线/归档失败/未提交改动原因保留）；`tests/sanitize.test.mjs` 按共享强语义更新 Authorization 占位期望并将 `describeError` 上限断言收紧为 ≤200；`tests/target-host-client.test.mjs` `sanitizeErrorText` 上限断言收紧 ≤200。先红后绿：旧代码上 CHO01 新回归 5 红 1 绿（功能字段锁为防倒退基线）、`check-log-sanitize` 三项泄漏红；修复后见 `artifacts/self-check-133/fix-144/report-144-h.md`（证据不入 Git）。

### 派单 143-B（CHO02/CHO04：R51 提示词契约补全，仅推 dev 不发版）

- R51（派单 141，基线提交 `e1c2944`）主控提示词调度 DSH 的完整口径：固定使用目标主机实时目录 `dsh-managed` 条目中的 DeepSeek 系列（只认独立 deepseek 族标识、大小写不敏感，有多个版本时取最新，不得写死带日期的模型名），AI 只决定推理等级、不再自行选择或改选模型，用户当次明确指定其他模型时除外；统一推理等级口径（范围明确的只读检索/机械修改用 low 或 high；方案已定的实现/写测/常规排障用 high；根因不明的疑难/并发与状态机/架构决策/高风险评审用 max；拿不准用 high）；DSH 不可用/无可用 DeepSeek/该 DeepSeek 全部供应商耗尽时降级 Antigravity，并硬性锁定标准 Neon 模型 `Gemini Neon`（`gemini-4-neon`，provider 串 `antigravity/gemini-4-neon`），不再使用旧混合模型；供应商故障只在同一 DeepSeek 模型内换供应商，该模型全部供应商耗尽不再尝试 DSH 池内其他模型；返工升级只提高推理等级，已是最高档仍不达标由主控重审方案或按现有规则评估 Antigravity；第五/六节执行器策略、派单字段与理由同步。
- 实际改动文件（与 `git show --name-only e1c2944` 一致）：`OVERVIEW.md`、`REQUIREMENTS.md`、`shared/prompt.ts`、`tests/prompt-render.test.mjs`、`tests/server-hook.test.mjs`。
- 派单 143-B（2026-12-23）补全与文档修正：① CHO02——DSH 推理等级改为必须按目标主机该模型实时声明的 `thinkingOptions` 显式传 `thinkingOptionId`，不得省略或传 `auto`（本插件创建的 dsh-managed 是手动会话，省略/auto 会取最高档而非 high）；模型未声明想要的档位时取实时目录最接近的已声明档；拿不准传 `high`；删除旧“省略时默认 high”措辞。② CHO03——取最新 DeepSeek 的规则改为与 dsh `shared/suppliers.ts:12-54` `compareDeepSeekModelNames` 完全一致：整个模型名大小写不敏感，连续数字段/非数字段交替分词逐段比较（数字段去前导零按数值，非数字段按字典序，段序列更长者更大，全部相同后原始文本决胜），降序取最大；共同样例经 dsh 只读真实实现逐对核对（`pro-1017` 先于 `flash-1214`、`v4.10` 先于 `v4.9`、`-01017` 与 `-1017` 数值相等后确定性文本决胜、`-1214` 先于 `-1017`、`notdeepseek` 不误报）。③ CHO04——补本 R51 条目，并修正 `OVERVIEW.md` 的 R51 改动文件清单与提交状态（`e1c2944` 已在 `dev`，含 `tests/server-hook.test.mjs`）。
- 新增 `tests/deepseek-order.test.mjs`（CHO02/CHO03 提示词与参考比较器共同样例、全序/边界），更新 `tests/prompt-render.test.mjs` R51 口径与断言；`dsh-orchestrator` 只读未改。

### 派单 140-B（R46 终审立项根治 CHO-R1，仅推 dev 不发版）

- CHO-R1（先红后绿）：`server/target-projects-tool.ts` 的获取后取消检查（`if (context.signal?.aborted) throw new QueryCancelled()`）原位于释放连接的 try/finally **之外**：abort 恰好落在 `resolveTargetHost` 已获取远端客户端之后的微任务窗时，抛错跳过 `finally { await release(); }`，遗留一个远端观察客户端直到插件 dispose。现把该检查移入 try 保护块内，任何时序下连接恰好释放一次；与 `remote-archive-tools.ts` `runArchiveCall` 的内层 try/finally 对称（后者获取后立即进 try，无此缺口，经源码核对与同角落时序测试锁定）。
- 新增 `tests/fix140b-cho.test.mjs` 2 条确定性时序用例：客户门控先 resolve、abort 作为下一个微任务注入（无睡眠、无概率竞态）——主用例断言取消文案不变、取消后零项目/分页请求、远端客户端恰好一次释放；对称防护用例对 `archive_remote_workspace` 锁定同角落契约。先红后绿：旧代码主用例红（dispose 0≠1）/对称用例绿 → 修后 2/2，全量 361 单测 + 16 UI 结构 + 10 真实浏览器 verify:ui 全绿。
- 出口表核对（派单第 7 条）：本仓无自有 RPC 注册（设置走宿主 registerSettings，校验文案固定）；三个智能体工具错误出口统一 `sanitizeErrorText`/`sanitizeArchiveWarning`（邮箱+凭据、先脱敏后限长 200），错误源为远端 SDK RPC 错误，插件运行时零本地 fs/os/path 操作（grep 核实），无本机主目录路径泄漏面；成功 payload 的 rootPath/cwd/projectId 等为选址/归档操作的功能字段，按统一做法第 3 条不脱敏。不为凑改动而改。
- REQUIREMENTS REQ-03 新增验收 3 与 2 条绑定；OVERVIEW 选址工具段现时态同步。证据 `artifacts/self-check-133/fix-140b/`（不入 Git）。

### 派单 137-B（R46 集中根治 S7/S1 + C1，仅推 dev 不发版）

- S7 退役完整性：删除 `server/notification-delivery.ts` 的 `onControllerHook` 死代码（deps 接口 + turn.before/turn.after/archive.after 三处 tap，无生产消费者）与 `tests/notification-delivery.test.mjs` 仅测该钩子的用例及夹具转发；清理 `server/sanitize.ts` 与 `notification-delivery.ts` 现时态引用已删补发模块的注释。**保留** `isRecoveryMessage`/`RECOVERY_MESSAGE_PREFIX` 过渡兼容（升级窗口内已排队补发消息）与及时投递核心逻辑零变化。
- S1 浏览器有界收尾：`tests/ui-browser/verify-ui.mjs` after() 移植 session-workbench SW-01 模式（5s 有限超时 + SIGKILL 兜底 + `closeAllConnections` + try/catch 故障隔离），负载下 close 永不 settle / keep-alive 不回调不再使门禁 worker 永久挂起。最坏时序探针：旧无界 HANG（红）→ 新有界 ~5s 确定性退出（绿）。
- C1：`requirements.paseo` >=0.22.0 → >=0.22.2（REQ-02 退役依赖 0.22.2 原生恢复补发）；OVERVIEW 现时态同步；sync-gates --apply 同步门禁。
- 新增 `tests/retirement-teardown-contract.test.mjs` 契约锁（S7/S1 先红后绿）。全门禁绿：typecheck/build:check/host-compile --managed-install/npm test（单测+16 结构+10 verify:ui）/check-requirements/check-docs/check-log-sanitize/sync-gates --check 0 违规。证据 `artifacts/self-check-133/fix-137b/`（不入 Git）。

### 派单 134-D（退役 REQ-02「中继恢复补发」，仅推 dev 不发版）

- 退役依据：Paseo 0.22.2 宿主已原生根治远程订阅断线静默死亡（观察客户端 `subscribeConnectionStatus` surfaced `DAEMON_CONNECTION_LOST`，`runWatch` 保留 `wasActive` 退避重开并对账补发）。派单 134-D 阶段 A 隔离实测（真实 0.22.2 中继 DO + 父/子双 daemon + 可控 TCP 断线代理 + 真实 `subscribe_agent` 持久订阅，零插件）13 场景全部符合预期，0.22.0 红基线复现失聪；阶段 B 补测 S-Prestart（P 重启期间子完成）与 S-long（≥90s 长断线）通过，合计 15 场景。证据：`artifacts/self-check-133/retire-134d/report-134d-phaseA.md`、`report-134d-phaseB.md`。
- 删除：`server/child-notify-recovery.ts`、`tests/child-notify-recovery.test.mjs`；`index.server.ts` 补发接线（`createChildNotifyRecovery`、`onControllerHook`、仅为补发的 `agent.create.after`、`settingsChanged` 补发调用、`dispose`）；`shared/settings.ts` 与 `client/settings.tsx` 三个设置项（`childNotifyRecoveryEnabled`/`childNotifyRecoveryMergeWindowSeconds`/`childNotifyRecoveryPollSeconds`）及其校验、修复与回退逻辑、设置页三行。
- 兼容：已持久化旧设置残留这三个键时，schema 剥离、插件加载与保存均不报错、其余设置值不丢（`tests/settings.test.mjs` 134-D 用例锁定）。
- 及时投递零变化：`server/notification-delivery.ts` 仅把原从已删模块导入的 `RECOVERY_MESSAGE_PREFIX` 改为内联同值常量，候选过滤与全部既有测试断言不变。
- 主控提示词：`shared/prompt.ts` 第九节第 3 条补一句「收到已关闭（closed）子会话的完成通知时，可直接 `send_agent_prompt` 续派恢复」（原补发消息里有、宿主通知里没有的指导），`tests/prompt-render.test.mjs` 渲染测试锁定。
- REQ-02 标 `retired` 并附退役依据（含 S-C2-activeChild 差异接受理由：宿主与不断线时父等待中子被归档的通知一致；`bound_to_parent` 副作用：插件退订再重订会改变订阅绑定性质）。先红后绿：旧代码单测 4 红 + 浏览器 1 红（恰为新增 5 条），删除后全门禁绿。红基线 `artifacts/self-check-133/retire-134d/red-baseline-134d-b.log`。

### 派单 134-A（audit-133-g2 §5 根治，仅推 dev 不发版）

- `G2-CHO-01`：`server/child-notify-recovery.ts` `runRecovery` 不再把父 `local.agents.ref(parentId).refresh()` 的 RPC 抛错归一为 null（父缺失）静默跳过：抛错是瞬时故障，置 `hadRetryableDeliveryFailure = true` 并按连续失败节流记日志（首条、任一 refresh 成功重置），跳过本轮以触发既有 4 次 / 15s 退避重试，次轮完成子会话完成补发；返回 null（父真缺失/已归档）仍跳过且不重试。根治恢复期瞬时 RPC 故障窄窗口下补发被永久丢失（REQ-02 补偿目的落空）。
- 回归：`tests/child-notify-recovery.test.mjs` 新增 2 条先红后绿用例（首轮抛错置 retryable 且次轮补发；null 锚用例不触发无效重试），测试替身新增 `failRefreshOnce` 瞬时抛错注入。REQUIREMENTS REQ-02 验收场景 6 与绑定同步。

## v0.7.1（2026-12-21）

### 派单 120-A（0.22.2 全量自检根治）

- `G1-CHO-01`：SDK `@getpaseo/plugin` 精确升级至 `0.22.2` 并同步 `package-lock.json`（传递依赖同为 `0.22.2`，不引入 `zod-aot`）；`requirements.paseo` 保持 `>=0.22.0`。
- `G1-CHO-02`：补齐 `v0.7.0` 中遗漏的 `106-B`（原生跨主机软归档工具）记录并移除「仅推 dev 不发版」措辞；彻底移除 `OVERVIEW.md` 残留 `### Unreleased` 段以收口单一版本历史源至 `CHANGELOG.md`；更新 `paseo-plugin.json` 简介补充原生软归档能力；刷新 5 处现时态版本字面量至 `0.22.2`。
- `G1-CHO-03`：`server/target-host-client.ts` `release()` 对 `remoteApi.dispose()` 改为 `.catch(() => {})`，防止覆写已成功归档结果或从 `list_target_projects` 逃逸未捕获异常。
- `G1-CHO-04`：`server/notification-delivery.ts` 在 `handle.refresh()` 返回 `null` 或缺 `agent` 快照时 fail-closed，严禁置位 `verifiedRoot = true`。
- `G1-CHO-05`：`client/settings.tsx` 将主机/路径映射行级错误改为按稳定 `row.key` 索引并在删除行时清理对应错误，防止红字错位；`reset()` 校验 `Promise<boolean>` 返回值并弹出成功/冲突 toast（`invalid` 状态复用同一逻辑）。

## v0.7.0（2026-12-21）

### 派单 109-B（F1 根治）：原生归档结构化结果全出口脱敏

- `archive_remote_workspace` 阻断/失败的结构化结果亦是宿主面向出口：`payload.error` 经 `sanitizeErrorText`，`warnings` 经新增 `sanitizeArchiveWarning` 递归脱敏（message 同口径；params 任意字符串与嵌套数组/对象字符串值经 redactSecrets+redactEmails 后限长 200，有界深度 4 层 + 循环引用保护），code/plugin/数值/布尔等非敏感结构字段完整保留；文本 detail 复用同一脱敏值。彻底消除 structuredContent 绕过脱敏契约的出口（宿主 blocked/failed 的 error 与 warnings 可携带上游 check 失败原文、git stderr、邮箱与凭据键值对，结构化结果进入主控 LLM 上下文与时间线/recorder 持久化）。
- 修正 `tests/remote-archive-workspace.test.mjs` 原「structuredContent.error 保留凭据原文」失真断言为文本+结构化双出口脱敏强断言，新增 warnings params 嵌套脱敏与循环引用防护回归；先红后绿（旧代码 3 红，证据 artifacts/wave6/fix-109b/red-baseline.txt，不入 Git）。
- REQUIREMENTS REQ-07 措辞与测试绑定同步；共享母版 repos.mjs 白名单补 sanitizeErrorText（F3），sync-gates --check 恢复 10/10 aligned。

### 派单 106-B（R35）：原生跨主机软归档工具 `archive_remote_agent` / `archive_remote_workspace`

- 基于 Paseo `0.22.x` 公开 SDK（`context.paseo.hosts.client(serverId)` → `agents.ref().refresh()/archive()`、`workspaces.ref().refresh()` / `workspaces.archive()`）新增原生跨主机软归档工具，淘汰「远端执行会话通过 `Start-Process` 后台延时脚本自归档」的实测双重必败绕路（受限沙箱拦截命名管道报 `connect EPERM` + 父 `pwsh` 退出强杀后台子进程）。
- 安全守卫：禁止主控自归档、运行中/初始化中默认拒绝（`allowRunning: true` 显式放行）、已归档幂等；工作区归档前全分页核查活跃会话，活跃数 > 0 一律拒绝且 `force` 不可绕过，任何分页截断/重复游标/超时/报错 fail-closed 放弃归档，`worktree` 未提交改动等 `warnings` 阻断时不自动 `force` 重试。
- 两工具共享单次 25 秒总预算（严格低于宿主 30 秒 RPC 上限），消费官方 `context.signal` 取消即止，远端连接恰好一次释放；抽离 `server/target-host-client.ts` 共享主机连接与单预算模块（`list_target_projects` 零回归），新增统一 `sanitizeErrorText` 错误脱敏限长出口。
- 提示词第三节第 3/5 条挂载时优先原生工具、禁用时平滑降级为准确 CLI 回退说明，绝不指引未挂载工具；保留公开 SDK 尚未覆盖的 `paseo stop`（单独中断不归档）/`paseo permit`/`paseo agent mode` 准确说明。

### v0.6.10（2026-12-20）

- 派单 100-B（仅推 dev，不发版）：G1-07 必修根治——notification-delivery 新增 `verifiedRoot` 身份门控。attach 在同一连接上先发 queue.subscribe 后发 refresh，队列快照正常先于 refresh 应答到达；此前 worker/子会话在身份确认前即可被强制超时（delay=0）或工具间隙路径误发 promote("interrupt")。现 `verifiedRoot` 仅在 refresh 成功且确认非 worker/非子会话后置位并立即重算投递；armForceTimer 与 tryInterrupt 同受门控，settingsChanged 重算、热重载补登记、订阅失败重连（teardown 重置标志重新验证）全部收口。最坏时序对抗先红后绿：refresh 挂起期间推送超宽限期 queued 快照 + 工具结束事件，旧代码 6 条新用例红（worker/子会话误发 promote），修复后 0 次 promote、refresh 确认根身份后立即投递，全套 340 单测 + 16 UI 结构 + 7 真实浏览器 verify:ui 全绿。
- G1-08 措辞/模块名同步：target-projects-tool 工具描述、注释与空结果 warning 及 OVERVIEW 现时态段更新为「无项目工作区自 Paseo 0.22.0 落地、按客户端能力 opt-in、插件 SDK 连接未声明（上游边界）」口径（测试断言同步）；notification-delivery 宿主模块名 `agent/finish-subscriptions` → `agent-subscriptions`（0.22.1 漂移，steer 入队行为不变）。
- 清单 `requirements.paseo` 升至 `>=0.22.0`；门禁模板经 sync-gates --apply 同步（check-log-sanitize 覆盖 process.stdout/stderr.write、release 强制 check-host-compile --managed-install、release-selftest 失败阻断负向用例）。REQUIREMENTS REQ-01 新增验收场景 4 与 6 条绑定。

## v0.6.9（2026-12-20）

- 派单 89-A（R3 集中根治，仅推 dev 不发版）：R3-G1-01 更正 `shared/settings.ts` 跨禁用窗口 Td 注释的陈旧 D 类语义（`rebuild subscription` → `log-only, never delivered`，与 `child-notify-recovery.ts` 单一口径，76-A 漏同步）。R3-G1-02 恢复开关关闭时合并窗口/轮询的任意非法/越界值由唯一验证权威 `validateCrossHostSettingsDraft` 统一修复（CH-L3 契约：上次有效持久值优先，否则 schema 默认 30/10），清理 `client/settings.tsx` 仅判 `Number.isFinite` 的局部回退逻辑；保存「关闭」不再被已禁用输入阻断。先红后绿：旧代码 4 条修复单测 + 1 条 verify:ui 浏览器用例红，修复后全绿；REQUIREMENTS REQ-06 新增验收场景 4 与 3 条绑定。
- R26 派单 82-B1：新增 `verify:ui` 真实浏览器 E2E 门禁（`tests/ui-browser/`，playwright-core + react-dom 仅 devDependencies，`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`，回退系统 Edge 无头，`CA_BROWSER_CHANNEL` 可覆盖），串入 `npm test`。在忠实 Paseo 0.22.1 `PageLayout` 壳体与 `useSettings` 宿主设置文档契约替身（loading→ready、schema 校验、单调 revision 乐观并发、可见 saving 窗口）中真实渲染设置屏：越界等待秒数/重复 serverId 保存 → 行级错误映射回原始行且像素高度>0、保存行提示未保存原因、数据不落盘；保存中按钮 `aria-disabled` 真实可断言；投递开关 off→on 真实点击保存即时生效（等待秒数输入随开关禁用/启用）；增删目标主机行真实点击无塌陷、空白行保存被过滤且 revision 水合后离开草稿；设置屏 0 嵌套 ScrollView。6 用例全绿，未发现产品缺陷（两处测试预期按真实行为修正：保存行 hint 优先显示 general 错误文案；空白行保存成功后被水合移除）。

## v0.6.8（2026-12-20）

- Dispatch 76-A (R23, 2026-12-20 user screenshot) root-cause fix: relay reconnects no longer wake long-finished historical parents. D-class children (idle/closed/error before Td, zero outage activity) stay in the recovery log counters but are NEVER delivered and never trigger a parent wake; the D section and its "rebuild subscription" guidance are removed from every recovery message. A C-only batch (post-outage archived residue, no A/B) is delivered only when the parent is running or waiting (`waitingOn > 0`); closed / idle-no-wait parents are skipped with a log line. A/B keep their full original semantics (incremental dedup persistence, per-parent bounded retry, closed/error summaries and resume guidance). No whitelist, no timestamp threshold.
- SDK alignment: `@getpaseo/plugin` pinned to exact `0.22.1` (transitive `@getpaseo/client`/`protocol`/`relay` also 0.22.1), matching all four hosts' Paseo 0.22.1; `package-lock.json` refreshed, no `zod-aot` introduced.
- Tests: 8 new dispatch 76-A regressions (pure-D matrix, C-only wake gate, C+D, A+D / B+D / A+C aggregates), red-then-green; 6 existing tests synced to the new contract — 4 assertion rewrites (D presence/D section in the mixed message, three pure-D delivery assertions) plus 2 fixture/stimulus adjustments with assertions intact (C-only Td-filter parent given waitingOn=1; save-streak stimulus switched from idle to running children). `tests/child-notify-recovery.test.mjs` 54 pass, 20 consecutive runs 0 failures; full suite 328 unit + 16 UI-structure pass; typecheck 0 errors.

## v0.6.7（2026-12-20）

- Dispatch 65-A R2-G1-01 (C5): `armPoll` is now single-flight. A settings save / disable→enable landing while a `hosts.list` poll RPC is in flight no longer arms a second perpetual poll chain (the in-flight tick's `finally` re-arms exactly one timer; a defensive clear guarantees at most one). Fixes the duplicated read-only polling introduced by the G1-09 re-arm.
- Dispatch 65-A R2-G1-02 (C5): `agent.turn.before` auto-registers an eligible root session regardless of the delivery switch (registration/running/attach are lifecycle facts; delivery stays gated by `enabled()` inside evaluate/tryInterrupt). A hot-reloaded controller with delivery off now resumes immediately on a mid-turn off→on save via `settingsChanged`, instead of waiting for the next turn. Worker/sub-session protection unchanged.
- Tests: R2-G1-01 (in-flight settings save never doubles the poll chain) and R2-G1-02 (hot-reload off→on mid-turn forces past-due delivery without a new turn), both 20× stable. Full suite 320 pass; typecheck 0.

## v0.6.6

- Dispatch 51-A root-cause fixes (G1): recovery redelivery messageId is now absolutely unique per delivery (`parent:serverId:Td:episode:random`), defeating the daemon's permanent fingerprint-receipt dedup conflict (`agent_request_key_conflict`) that previously dropped updated aggregate notices (G1-01); a single parent's transient delivery failure triggers a bounded retry that redelivers only the failed parent, with incremental dedup persistence (G1-04/G1-08); attach establishment checks never reject and refresh runs in a microtask, closing the unhandledRejection window (G1-02); promote continuations carry a generation guard so a stale round cannot pollute a newer one (G1-03); disabled recovery stops background polling and the cross-disable-window Td semantics are documented (G1-09); the child-list page cap logs a sanitized incomplete warning (G1-10); corrupt config sync errors are sanitized (G1-11); a shared `server/sanitize.ts` redacts before capping (item 8).
- Dispatch 51-A G1-00 (online must-fix): running state is driven by the authoritative `agent.turn.before`/`agent.turn.after` lifecycle hooks (the former `handle.subscribe` never pushed server updates); hot-reloaded controllers auto-register at turn.before; refresh only confirms running and untracks worker/sub-sessions. Fixes queued notices not inserting for ~10 minutes.
- R20: added REQUIREMENTS.md original-needs archive (6 active REQs).
- Gates: synced check-requirements gate, exact ASAR pickle reader, redacted local-daemon-connection (dispatch 53).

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
