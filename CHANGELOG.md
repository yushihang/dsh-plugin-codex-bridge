# 更新日志

本项目遵循[语义化版本](https://semver.org/lang/zh-CN/)；格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

发布记录与比较链接见 [Releases](https://github.com/heswy/dsh-plugin-codex-bridge/releases)。

## [0.2.0] - 2026-12-29

### 新增

- **按 Session 设置实际模型与推理等级**：桌面插件 `task`/`send` 请求支持可选 `model` 与 `reasoningEffort`，新增 `modelSelection` 能力声明；宿主通过 `sessionController.resolveAgent()` + Agent `model.select()` 应用并回读核实，使用 `llm` 模型目录与 `resolveCallConfig()` 校验。只修改目标 Session，不调用会写全局默认的 `sessionController.selectModel()`。`relay.py` 的 `task`/`send` 新增 `--model` / `--reasoning-effort`，支持新会话与已有会话的 Low、能力协商、回执实际值核对和失败回执。
- **桌面插件内建新任务派发**：投递箱新增 `kind: "task"` 请求（`workspace` + 可选 `title` + `text`）。运行中的 DSH 桌面宿主复用/注册工作区、创建并命名会话，再以 `queue` 投递首条消息，不需要另起 DSH Web 宿主或认证；回执包含 `sessionId` / `workspaceId` / `workspacePath` / `title` / `textSha256`。
- `sessions.json` 发布 `capabilities`（`prompt`、`task`），发送端可据此协商；`codex2dsh` 的 `relay.py` 新增 `task` 命令，优先走桌面插件，旧插件/不可用时回退 `new_task.py` 独立宿主流程。
- `codex2dsh` skill 增加“何时派发、何时自己完成”的分工规则，并明确“需要派发时由 Codex App 调用 skill，不需要则 Codex 自己做”。
- `codex2dsh` 的分工判定改由 Codex 自行完成：根据任务本身与它对 DSH（DeepSeek）及 Codex 能力的评估决定是否派发——非常明确、独立、两边完成结果应差不多的任务交给 DSH；需要先生成 plan/方案再执行、开放式或需持续判断的任务由 Codex 自己完成。

### 修复

- **归档回执的客户端查找**：`relay.py` 的 `status`、`wait_receipt` 以及 `task`/`send` 已有回执预检查现在同时搜索 `receipts/` 与 `archive/`，避免 30 天归档后的旧任务一直等到超时或重复发布请求。
- **同 Session 排队不占满并发槽**：插件调度器按目标 Session 去重领取，同一 Session 只保留一个在途请求，排队请求不再占用 `maxConcurrency` 槽位阻塞其他 Session；补充 fairness 并发测试。
- **投递箱队头阻塞**：新增 `inbox.maxConcurrency`（默认 4，1–32）有界并发，不同 Session 并发处理、同一 Session 按领取顺序串行；新增故障注入测试覆盖慢请求不阻塞其他 Session、超时重试不重复派发与重启后遗留 claim 的未知回执。
- **回执归档与监控**：新增 `inbox.receiptRetentionDays`（默认 30 天，0 关闭），旧回执移入 `archive/YYYY-MM/` 而保留，重复 id/损坏重试同时查询热目录与归档以保持幂等；`status()` 暴露回执/归档/拒绝文件统计与 `staleClaims`。保留轮询而非 `fs.watch`。
- **故障边界文档**：明确“接受后写回执前崩溃”只能生成 `delivery-interrupted` 未知回执、不自动重投，不是严格 exactly-once。
- **DSH 0.4 共享工作区存储（v3）**：读取 `storages/workspace.json` 时兼容 v2 的 `entry.path` 与 v3 的 `tables.environments[defaultEnvironmentId].resources[0].path`；此前只读 `entry.path` 导致 0.4 上外部工作区列表恒为空、同步实际失效。`doctor` 新增 `file.registryFile.workspacePaths` 检查，`tests/dry-run.mjs` 同步适配。
- **删除记忆与状态文件**：本地工作区列表读取瞬时失败时不再把 `lastSeen` 全部误记为删除；状态文件仅在内容变化时写入，不再每轮刷新 `updatedAt`。
- **投递箱健壮性**：损坏的同 id 重试不再覆盖已有回执；拒绝回执按请求体声明的 id 命名；`deliveryTimeoutMs` 覆盖会话列表、工作区创建、会话创建/命名与投递全过程；崩溃遗留的过期 `.claim` 文件会生成 `delivery-interrupted` 回执而不是永久卡住。
- **会话归组**：跳过已由其他工作区记账的会话（DSH 0.4 移动会话后不再每轮重复 attach 失败）；修正文档中“注册表复核 cwd”的旧描述。
- **发送端**：`tools/send.mjs` 仅在回执 `ok` 且 `accepted` 都为 true 时退出 0，与文档语义一致。
- **DSH 0.4 工作区兼容**：DSH 0.4 的 `workspaceRegistry.list()` 实体不再暴露 `path`，工作区目录改由 `environments.mainDirectory(defaultEnvironmentId)` 解析。此前每次对账都会把已有工作区误判为缺失、重复 `create()` 并上报“新增”，`doctor` 的 `entity.workspace.path` 也失败；现在兼容 0.2 的 `entity.path` 与 0.4 的 environment 路径。
- **DSH 0.4 连接契约**：`connection.fetch.register` 补充 `requestBody: 'buffered'`（0.4 的 `ConnectionFetchRoute` 必填字段）。
- **会话归组**：跳过 `origin` 为 `subagent` / `side` 的会话，不再把它们挂到工作区，也不会用纯子代理会话目录推断工作区。
- **投递箱幂等与安全**：校验请求 `id`（防路径穿越）；同一 `id` 已有回执时丢弃重复请求，不再重复创建会话/投递；`send.mjs` 校验 id、拒绝覆盖不同内容的待处理请求、原子发布请求并复用已有回执；发送端列表隐藏 `subagent` / `side`。
- **冷启动不丢请求**：`sessionController` 尚未就绪时，投递箱本轮不取件、不把暂态启动失败写成永久失败回执，留待下一秒或桌面就绪后重试。

### 文档

- README（中英文）、`codex2dsh` skill 与投递箱协议同步说明 Codex App 的接入方式（skill + shell，正向回传依赖 App 自带 `codex queue` CLI）、桌面 `task` 派发流程与 DSH 0.4 兼容边界。
- 修正 `dsh2codex` README 中不存在的独立仓库安装地址与 Python 版本说明（3.9+）。

### 修复（承接 0.1.0 后的未发布改动）

- 点刷新后工作区出现了、但外部宿主新建的**对话**没进来：工作区归组原来只处理“成员为空”的记录，于是“在已有会话的工作区里新建的对话”永远不会被记账，一直停在“未分组”。现在对每个工作区都按插件从会话索引读到的 `header.cwd` 规范化匹配并断言归组：已在账上或已属于其他工作区的会话跳过（幂等）。
- 外部新建的对话不会自动出现在桌面：会话目录是按连接拉取的客户端投影，客户端没有刷新接口（服务目录里没有 `connection`，也没有会话列表刷新方法）。新增配置 `clientRefresh`（默认 `true`）：点击刷新成功后重载视图，使按钮等同于「工作区对账 + 重新拉取视图」；`'on-change'` 恢复成只在对账确有变化时重载，`false` 关闭。
- 归组只对宿主已观测到的会话生效：注册表的 `list().sessionIds` 是经它自己 startup/live 索引过滤的投影，因此仅存在于持久层的会话即使 cwd 匹配也不会出现在工作区名下（会被记进 `attachFailed`）。子代理会话（`origin: 'subagent'`）不属于任何工作区，应跳过。

## [0.1.0] - 2026-10-14

首个版本：把 DSH 之间、以及 DSH 与 Codex 之间的协作链路做成一个可安装、可离线验证的插件。

### 新增

- DSH 插件本体：把其他 DSH 进程注册的工作区同步进正在运行的桌面窗口，包含工作区对账、删除记忆（避免已删除的工作区被会话目录重新注册）与会话挂载。
- 文件投递箱：外部驱动（Codex 等）向桌面持有的会话投递消息，不抢会话写锁、不需要重启；`steer` 默认关闭，需显式开启才会打断进行中的回合。
- 发送端 CLI `tools/send.mjs`：`--list` 查看宿主发布的会话索引，其余参数按投递箱协议投递并等待回执。
- 双向 skill：DSH 侧 `skills/dsh2codex`（交回通知与状态处理）、Codex 侧 `codex-skills/codex2dsh`（任务派发与审查反馈）。
- 离线测试套件与 CI：4 个 Node 测试（包契约、工作区对账、投递箱、端到端中继）与 2 个 Python 测试，在 ubuntu/macos 上执行。

### 修复

- 客户端半注册的注册 id 必须等于包名，否则每次冷启动都会出现 duplicate registration。
- `dsh2codex` 在 PATH 上第一个 `codex` 不可用时会继续查找下一个候选，而不是直接失败；测试也不再可能触到真实 CLI。

### 文档

- README 重写为项目门面（中文主文档 + 完整英文版），深入内容移入 `docs/`：Codex 接入说明、投递箱协议、内部机制。

### 打包与许可

- 统一许可证为 MIT（heswy），plugin 与两个 skill 分别附带同文许可证。
- 分发包纳入 `skills/` 与 `codex-skills/`，使安装后的包自洽。

### 已知边界

- 插件依赖 DSH 内部服务契约，运行时 `doctor` 检查并报告漂移；没有版本闸门，不代表兼容所有 DSH 版本。
- 已用 DSH `0.2.0-rc.2` 与 Node.js 20+ 验证；完整双向协作另需 Python 3.10+、Git，以及支持 `queue --thread --message` 的 Codex CLI。

<!-- 下面两条链接指向 v0.1.0 tag：在 tag 推送前它们会解析到 404（悬空链接），发版推送 tag 后自动生效，届时无需改动。 -->

[0.2.0]: https://github.com/yushihang/dsh-plugin-codex-bridge/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/heswy/dsh-plugin-codex-bridge/releases/tag/v0.1.0
