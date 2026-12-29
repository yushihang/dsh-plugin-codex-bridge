# 内部机制与实测证据

这份文档回答**"为什么这么设计"**。下面每一条都是在本机实测得到的
（DSH `0.2.0-rc.2`、macOS、2026-10-13），不是推测；凡未验证的都会明说。

## 为什么需要这一层：数据只有一份，但列表不会自己更新

| 事实 | 证据 |
|---|---|
| 会话与工作区数据**只有一份**，在 `~/.dsh/` 下共享 | `~/.dsh/sessions/`、`~/.dsh/storages/workspace.json` |
| profile 只隔离**配置 / 插件**，不隔离数据 | `~/.dsh/profiles/desktop/`、`~/.dsh/profiles/web/` 里只有 `cordis.yml`、`cordis.patch.yml`、`package.json`、`node_modules`，**没有任何 storages** |
| 独立 Web 实例建的会话，桌面能打开并**继续写** | 桌面 14:36 重启后对 `session-8734a6fd-…` 加锁、14:37 写入同一条会话日志 |
| 但工作区**列表**不会跟着变 | 工作区注册表只在**空库时**按会话历史引导一次，之后不再重扫；其自身文档写明"外部变更延迟可见 —— 项目只能在下次刷新或重启后反映出来" |
| 两个活着的宿主还会互相覆盖 | 谁最后写领域文件谁生效，外部注册项会被桌面随后的任一次写入抹掉 |

结果：外部建的会话在桌面上显示在**"未分组"**下——而"未分组"正是"会话所属工作区不在工作区列表里"的落点。

## 宿主半怎么对账（只增不改）

每 `intervalMs`（默认 5s）跑一轮：

1. 读共享的 `storages/workspace.json`（当普通文件读，所以看到的是**外部真相**，而不是本进程自己的内存副本），取出所有已登记的工作区路径；
2. （**默认不做**，需把 `includeUngroupedSessions` 打开）再取 `sessionQuery.listSessions()` 的 `header.cwd`，作为"有会话跑过、但没有工作区覆盖"的候选目录；
3. 凡是**在共享文件里存在、但本地活注册表里没有**、且目录仍然存在的 → 调 `ctx.workspaceRegistry.create(path)` 补上。这一步就是全部关键：它既持久化记录，又在 workspace follow 流上发布变更，**已经打开的侧栏因此自己就更新了**；
4. 对每个工作区，把 `header.cwd` 规范化后匹配其目录的会话用 `attachSession(sessionId)` 归组；已在账上的跳过，已由**其他工作区**记账的会话也跳过（不撤销 DSH 0.4 中用户移动会话的结果）。

**永不重命名、永不重排、永不归档、永不删除任何工作区。**

> **DSH 0.4 兼容（本 fork）**：0.4 的 `workspaceRegistry.list()` 返回的实体不再带 `path`，目录改由 `registry.environments.mainDirectory(workspace.defaultEnvironmentId)` 取得。本 fork 同时识别 `entity.path`（0.2）与 environment 路径（0.4）；否则每轮都会把已有工作区误判为缺失而重复 `create()`，`doctor` 的 `entity.workspace.path` 自检也会失败。0.4 的共享 `storages/workspace.json` 也升级到 v3：工作区记录的 `path` 移到了 `tables.environments[defaultEnvironmentId].resources[0].path`，本 fork 读取外部工作区时同时兼容 v2 的 `path` 与 v3 的 environments 表，并在 `doctor` 中用 `file.registryFile.workspacePaths` 自检。另外 0.4 的 `connection.fetch.register` 要求 `requestBody` 字段，本 fork 已补充；0.4 的 `attachSession` 不再校验 cwd，归组前由插件自己按 `header.cwd` 规范化匹配，并跳过已属于其他工作区的会话。

## 删除会被记住（为什么需要这一层）

DSH 删除工作区时**不动文件夹、不动会话历史**——被删掉的工作区的会话会显示在"未分组"下，
于是它和"有会话跑过、但从来没登记过工作区"长得一模一样。任何"从会话目录反推工作区"的规则
都会把用户删掉的工作区又登记回来，表现出来就是"**我删了，刷新一下它又回来了**"。

这个插件用两层挡住它：

1. **推断默认关闭**（`includeUngroupedSessions: false`），默认情况下根本不会从会话目录反推；
2. **删除记忆**：任何从活注册表里消失的路径都会被记进 `tombstones`（持久化在 `stateFile`，
   默认 `~/.dsh/workspace-sync/state.json`）。推断出的候选命中名单就跳过，记在每轮结果的
   `suppressed` 里。只有**显式登记**（另一个宿主把工作区写进共享文件）才覆盖删除记忆——
   那是明确指令而非推断；用户手动重新添加工作区同样会解除它。

所以：你删掉的工作区不会因为刷新回来；删除记忆重启后依然有效；只有删掉状态文件才会丢失它
（那时只会重新学习一遍，而推断默认关闭，不会立刻复活任何东西）。

## 投递箱为什么必须由锁持有者代投

一条 Session 只有一个写者。桌面窗口打开某条会话时持有它的 `session.lock`，另一个宿主进程
去写就会拿到 `session/writer-held` —— **这是设计，不是 bug**（两个进程同时写会把会话日志写坏）。

所以消息只能由**持有锁的那个进程**投递，而这个插件正好跑在桌面进程里：别的进程把 JSON 丢进
`$DSH_HOME/inbox/`，插件取走并用 `sessionController.prompt(...)` 投进目标会话。

文件层是**读写不对称**的：读（`sessions.json`、会话日志）谁都可以做，冷读安全；写必须走锁的持有者。

## 不打断保证

- `mode` 默认 `queue`：正在跑的轮次不受影响，消息等这一轮结束才被处理——回执里的
  `queuedBehindRunningTurn: true` 就是这个含义；
- `steer` 默认拒绝（想开就在 profile patch 里设 `inbox.allowSteer: true`）；
- 插件从不取消、不中断、不归档、不抢锁；投递失败只写回执，不会反复重试打搅会话。

投递路径的已知边界（实测踩到的两个坑，都已在代码里处理）：

| 现象 | 原因 | 处理 |
|---|---|---|
| `Cannot read properties of undefined (reading 'throwIfAborted')` | `sessionController.prompt` 第一行就调用 `signal.throwIfAborted()`，传 `undefined` 直接抛 | 永远传真实 `AbortController` 的 signal |
| 投递 promise 永不 settle | 中止 signal **不会**让一个不 resolve 的 promise settle | `Promise.race([prompt, deadline])`，超时记 `delivery-timeout` |

## 改客户端半时务必原子写入

实测教训（2026-10-14）：`lib/client.js` 是被宿主**实时 serve 给浏览器**的脚本。用普通
"覆盖式写入"改它时，如果页面恰好在写入的瞬间重载（例如刷新按钮触发了视图重载），
浏览器会取到**半个文件**，于是：

```
Error: web boot: 1 entry did not activate
dsh-plugin-codex-bridge: import failed: bundle script …&rev=… failed to load
```

应用会因此重启。安全的做法：**写临时文件再 `rename`**（同目录、原子替换），或在编辑
期间确保没有页面会重载。宿主半（`lib/index.js`）没有这个问题（改完需要重挂才生效）。

## 刻意不做的事

- 不抢锁、不改写锁语义、不替别的宿主写会话日志；
- 不删除、不重命名、不归档工作区；
- 不自动合码、不自动发布、不自动创建 PR；
- 不做无限重试：结果不可确认时**停下**（投递箱写回执；交回通知写 `unknown` 并停止重发）。

## 按 Session 设置模型与推理等级（为什么不用 `sessionController.selectModel`）

DSH 0.4 的 `sessionController.selectModel(request)` 在调用 `agent.model.select(selection)` 之后，还会异步调用 `agentDefaultModel.saveSelection(selection)` 写回 profile 的全局默认模型。这不符合"只改目标 Session、不改全局默认"的要求，因此桥接插件不调用它。

插件在宿主内使用 DSH 官方公开接口完成同样的事：

1. 读取只读的 `agentDefaultModel.currentSelection()`（新建会话的基础）或 `agent.model.current()`（已有会话的基础）；
2. 通过 `llm.listProviders()` / `llm.listModels(provider)` 检查请求的模型在实时目录中（支持裸模型 id 与 `provider/model`）；
3. 通过 `llm.resolveCallConfig(selection)` 校验模型与推理等级，并从返回值取实际生效的默认等级；
4. 通过 `sessionController.resolveAgent(sessionId)` 获取目标会话的 live Agent（若另一宿主持锁会得到 `session/writer-held`，不抢锁、不创建替代会话），再调用 `agent.model.select(selection)` 写入仅属于该 Session 的 `model/selection` 事件，并回读 `agent.model.current()` 核实；
5. 回执写 `requestedModelSelection`、实际 `modelSelection` 与 `previousModelSelection`；不支持的值返回 `model-selection-failed` 与具体 `code` / `details`，不会静默忽略。

DSH 0.4 当前 DeepSeek 模型目录可选的推理等级是 `off`、`low`、`high`、`max`；不同 provider/model 的等级集合由模型元数据决定，插件运行时动态校验。`sessions.json` 的 `capabilities` 只有在宿主具备上述接口时才声明 `modelSelection`，`relay.py` 据此拒绝向旧宿主发布带模型参数的请求。

## 投递箱的并发、回执归档与故障边界

- **轮询保留**：仍按 `inbox.intervalMs` 轮询目录，不改为 `fs.watch`；每秒扫描一次的成本可接受，也避免漏掉文件事件丢任务。
- **队头阻塞**：不同 Session 的请求在 `inbox.maxConcurrency`（默认 4，范围 1–32）内有界并发处理；同一 Session 通过目标锁保持领取顺序串行，并且每次每个目标 Session 最多只领取一个请求，排队等待同 Session 锁的请求不会占满并发槽而阻塞其他 Session。一个慢请求最多影响它自己的 Session，不再让其他 Session 等到它的 `deliveryTimeoutMs`。
- **回执保留与归档**：热回执保留 `inbox.receiptRetentionDays` 天（默认 30，0 表示关闭归档），之后移到 `archive/YYYY-MM/` 而**不删除**。宿主幂等查询（正常重复与损坏重试）与 `relay.py` 的 `status`、`wait_receipt`、`task`/`send` 已有回执预检查都会同时查询热目录与归档；归档内容不重写。`status()` 暴露 `files.receipts/archive/rejected` 的数量、字节数、最老时间，以及 `pending`、`staleClaims` 等监控字段。
- **崩溃窗口与 exactly-once**：若宿主已接受请求但尚未写回执时进程退出，遗留的 `.claim` 不能证明请求是否已执行；约 5 分钟后写入 `delivery-interrupted` 未知回执并保留原文件到 `rejected/`，不自动重投。这保留可审计性与保守去重，但不是严格 exactly-once；不要恢复已确认的运行中任务或删除原请求证据。
- **故障注入测试**：测试覆盖卡住请求超时后其他 Session 仍完成、同 Session 串行顺序、超时后同 id 重试不重复派发、重启后遗留 claim 写未知回执，以及归档后重复/损坏重试仍命中幂等记录。
