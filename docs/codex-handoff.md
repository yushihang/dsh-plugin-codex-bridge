# 投递箱协议：向 DSH 会话投递消息或派发新任务

> 写给外部驱动（Codex / 任何 agent）：如何把一条指令投进**已经在桌面窗口里打开**的
> DSH 会话，或在桌面宿主内创建/复用一个工作区与会话并投递首条任务，而不会撞上 `session/writer-held`。

**前置条件**：DSH 桌面应用正在运行且已加载投递箱插件。判断方法：`~/.dsh/inbox/sessions.json` 存在且 `count > 0`。

## 一、背景

DSH 的一条 Session 只有一个写者。桌面窗口打开某条会话时会持有 `session.lock`；另一个宿主进程去写同一会话会拿到 `session/writer-held`。

所以往「桌面已打开的会话」投消息，只能由**持有锁的桌面进程自己**投递。做法：把请求写成 JSON 文件放进 `$DSH_HOME/inbox/`，桌面进程取走并用 `sessionController.prompt()` 投进目标会话——**你不碰锁、不碰会话日志、不碰凭据**。

## 二、通道

投递箱目录：`~/.dsh/inbox/`（即 `$DSH_HOME/inbox/`）

| 路径 | 作用 |
|---|---|
| `~/.dsh/inbox/<id>.json` | 你投入的请求（`id` 也是默认请求 ID，禁止路径分隔符） |
| `~/.dsh/inbox/receipts/<id>.json` | 处理结果（回执） |
| `~/.dsh/inbox/archive/YYYY-MM/<id>.json` | 超过 `receiptRetentionDays`（默认 30 天）的归档回执；不删除，重复 id 查询会继续命中 |
| `~/.dsh/inbox/rejected/<id>.json` | 被拒的请求（格式错、要求 steer 等），原样保留 |
| `~/.dsh/inbox/sessions.json` | 宿主发布的会话索引：`items` + `capabilities` |

`sessions.json` 的 `capabilities` 由宿主声明实际可做的事：`prompt`（向已有会话投递）与 `task`（创建/复用工作区与会话并投递首条任务）。发送前先检查所需能力；只对 `count > 0` 的索引才能确认会话目标。

本 fork 额外声明 `modelSelection`：`prompt` / `task` 请求可选携带 `model` 与 `reasoningEffort`，由宿主按该 Session 的实际模型目录校验并应用。旧宿主没有该能力时，`relay.py` 在发布请求前就会拒绝带模型参数的调用。

## 三、A. 向已有会话投递（`kind: "prompt"`，默认）

1. 先拿 sessionId：`python3 ~/.codex/skills/codex2dsh/scripts/relay.py list` 或 `node <repo>/tools/send.mjs --list`；跳过 `origin` 为 `subagent` / `side` 的条目。
2. 投递并等回执（推荐，`relay.py` 会校验目标在索引里、原子发布、不覆盖不同的待处理请求）：

```sh
python3 ~/.codex/skills/codex2dsh/scripts/relay.py send \
  --session '<sessionId>' \
  --id '<稳定唯一的 requestId>' \
  --text-file '<正文文件>' \
  --timeout 30
```

或直接写 `~/.dsh/inbox/<id>.json`：

```json
{
  "sessionId": "session-7502f96e-6e67-42dd-9994-ef3d51b4b326",
  "text": "PR #10 的审查意见：……",
  "mode": "queue",
  "model": "deepseek-flash",
  "reasoningEffort": "low",
  "id": "codex-2026-10-13-1",
  "from": "codex"
}
```

然后轮询 `~/.dsh/inbox/receipts/<id>.json`（约 1 秒内出现）。

## 四、B. 新建/复用工作区并创建会话（`kind: "task"`，插件 v0.2+）

需要 `sessions.json` 的 `capabilities` 包含 `task`。运行中的桌面宿主会：

1. `workspaceRegistry.create(workspace)` 复用或注册已有目录；
2. `sessionController.create({ workspaceId })` 在桌面宿主内创建会话；
3. 可选调用 `sessionController.rename` 设置标题（失败时回执带 `warnings`，任务仍继续）；
4. 若请求带 `model` / `reasoningEffort`，在创建会话前按实时模型目录校验，并在新会话创建后通过该 Session 的 `model.select()` 应用（只影响新会话，不改全局默认）；
5. 用 `sessionController.prompt(..., mode: "queue")` 投递首条消息。

```sh
python3 ~/.codex/skills/codex2dsh/scripts/relay.py task \
  --workspace '/absolute/path/to/existing-directory' \
  --title '任务标题' \
  --text-file '/absolute/path/to/task.md' \
  --id 'codex-task-001' \
  --timeout 30
```

等价请求文件：

```json
{
  "kind": "task",
  "workspace": "/absolute/path/to/existing-directory",
  "title": "任务标题",
  "text": "……",
  "mode": "queue",
  "model": "deepseek-flash",
  "reasoningEffort": "low",
  "id": "codex-task-001",
  "from": "codex"
}
```

成功回执 `ok:true, accepted:true` 并带回 `sessionId`、`workspaceId`、`workspacePath`、`title`、`textSha256`；带模型参数时还带回实际 `modelSelection`（`provider`/`model`/`reasoningEffort`）、`requestedModelSelection` 与 `previousModelSelection`。`accepted` 只表示已接受，不表示任务完成；后续审查意见用 `relay.py send --session '<sessionId>'` 投回同一会话，也可用 `--model`/`--reasoning-effort` 继续指定该会话的模型/等级。

## 五、字段

| 字段 | 适用 | 必填 | 说明 |
|---|---|---|---|
| `sessionId` | prompt | 是 | 目标会话 id |
| `workspace` | task | 是 | 已存在目录的绝对路径 |
| `title` | task | 否 | 非空且不超过 500 字符 |
| `text` | 两者 | 是 | 正文，非空白；上限默认 200 000 字节 |
| `kind` | 两者 | 否 | 默认 `prompt`；`task` 表示创建/复用工作区与会话并投递 |
| `mode` | 两者 | 否 | `queue`（默认）：排队等当前轮次结束；`steer` 会插话到正在跑的轮次，宿主默认拒绝，`task` 只允许 `queue` |
| `model` | 两者 | 否 | DSH 当前模型目录中的模型 id 或 `provider/model`（如 `deepseek-flash`、`deepseek-account/deepseek-flash`）；默认不传保持原配置 |
| `reasoningEffort` | 两者 | 否 | 模型支持的推理等级（DSH 0.4 当前 DeepSeek 目录：`off`/`low`/`high`/`max`），大小写不敏感规范化为小写；宿主按实际模型目录校验 |
| `id` | 两者 | 否 | 幂等键，默认取文件名；必须匹配 `[A-Za-z0-9][A-Za-z0-9._-]{0,199}`。**同一条指令重试必须复用同一个 id** |
| `from` | 两者 | 否 | 溯源标签，会写进回执 |

## 六、怎么读回执

| 回执 | 含义 | 你该做什么 |
|---|---|---|
| `ok:true, accepted:true` | 已被会话接受（task 回执另含 `sessionId` / `workspaceId`） | 结束；不要重复投 |
| `ok:true, accepted:true` 且带 `modelSelection` | 已应用并回读核实的实际 `provider`/`model`/`reasoningEffort`；只改变目标 Session，不改全局默认 | 核对 `modelSelection` 与请求一致；`accepted` 仍不代表完成 |
| `ok:true, queuedBehindRunningTurn:true` | 目标正在跑一轮，消息**排队等它结束**（没有打断它） | 正常，等即可 |
| `ok:true, duplicate:true` | 该 id 已有回执，重复请求被丢弃 | 读取原回执，停止重投 |
| `ok:false, code:"session/writer-held"` | 锁不在桌面手里 | **不要重试**，报告给用户 |
| `ok:false, reason:"steer-disabled"` | 你用了 `steer` | 改成 `queue` 重投（同 id 或新 id 均可） |
| `ok:false, reason:"bad-session-id" / "bad-id" / "bad-kind" / "bad-workspace" / "bad-title" / "empty-text" / "text-too-long" / "bad-mode" / "unreadable-request"` | 请求本身有问题 | 修正请求 |
| `ok:false, reason:"task-failed"`，`code:"task-unsupported"` | 宿主没有 `sessionController.create` / `workspaceRegistry.create`，不支持 task | 升级插件/DSH，或改用回退的独立宿主流程 |
| `ok:false, reason:"task-failed"`，`code:"bad-workspace"` | 目录不存在/不是目录 | 修正 workspace 路径 |
| `ok:false, reason:"model-selection-failed"`，`code:"unsupported-reasoning-effort"` / `"model-unavailable"` / `"ambiguous-model"` / `"model-selection-unsupported"` 等 | 模型/推理等级未应用；`message` 与 `details` 说明原因（如 `details.availableReasoningEfforts`） | 按回执修正 `--model`/`--reasoning-effort` 或升级插件；不要用提示词或换 id 假装生效 |
| `ok:false, reason:"delivery-failed" / "task-failed" / "delivery-timeout"` 且带 `code` | 投递时报错；task 的 `sessionId` 可能已创建 | 查看 `sessionId`/`workspaceId` 与回执，不要盲目重试或换 id |
| `ok:false, reason:"delivery-interrupted"` | 宿主上次处理请求时中断（例如进程崩溃），结果未知 | 核对会话与回执后再人工处理，不要盲目重投 |
| 等不到回执 | 桌面应用没在运行，或插件未加载 | 请求会**留在收件箱**，等桌面下次启动时投递；不要循环重投 |

`inbox.deliveryTimeoutMs` 约束整条请求的处理（包括 task 的会话列表、工作区创建、会话创建/命名与首条投递）。不同 Session 的请求按 `inbox.maxConcurrency`（默认 4）有界并发处理，同一 Session 的请求保持串行顺序，并且同一 Session 每次只领取一个请求，排队请求不会占用其他 Session 的并发槽；轮询保持约 1 秒一次，不依赖 `fs.watch`。

回执热目录默认保留 30 天，之后移至 `archive/YYYY-MM/`；归档文件不会被自动删除，重复 id 的幂等查询、`relay.py status` 等待回执以及 `task`/`send` 的已有回执预检查都会同时查找热目录与归档。若要手动清理归档，需要先接受该 id 的去重记忆会丢失。可通过 `GET /api/workspace-sync` 返回的 `inbox` 状态查看 `pending`、`staleClaims`、`maxConcurrency`、`receiptRetentionDays` 以及 `files.receipts/archive/rejected` 的数量、字节数和最老时间。

**故障边界（非严格 exactly-once）**：如果在投递请求被宿主接受之后、回执写回之前进程崩溃，重启后只能从遗留的 `.claim` 文件判断“结果未知”。约 5 分钟后会生成 `reason:"delivery-interrupted"` 的未知结果回执，不会自动重投；这是保守的至少不重复/可审计处理，不是严格 exactly-once，需要人工核对目标 Session 或原 `requestId` 后再决定后续操作。

## 七、硬规则

1. **只用 `mode: "queue"`。** `steer` 会插话到正在跑的轮次，宿主默认拒绝。
2. **`id` 是幂等键**：同一条逻辑指令的所有重试必须复用同一个 `id`，不要用它承载不同内容/目标；否则主机/helper 会拒绝或返回已有回执。
3. **不要碰 `session.lock`、不要抢锁、不要为了投递另建开发任务。**
4. 消息进入会话日志时是**用户消息**（`source.kind = "user"`）——界面上看起来就像用户发的。
   模型/推理等级通过可选的 `model`/`reasoningEffort` 字段由宿主设置，不要仅写进提示词冒充生效。
5. **回执只代表“已被接受”，不代表任务完成。** 判断是否完成要看它实际改了什么（分支、文件、PR、测试），或者直接问用户。
6. **推荐调用协议**：向已有会话先按原来的直连方式发；**只有**拿到 `session/writer-held` 时才改用投递箱。新任务优先用 `relay.py task` 交给桌面插件；没有兼容插件时按 `codex2dsh` skill 的回退流程启动独立宿主。
