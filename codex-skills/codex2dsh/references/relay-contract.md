# 桌面投递箱合同

桌面 relay 依赖用户另行安装的兼容 DSH 桥接插件（本项目修复版 `dsh-plugin-codex-bridge` v0.2+ 已验证）。使用前读取实际安装版的 `docs/codex-handoff.md` 与实现/发送工具（`lib/inbox.js`、`tools/send.mjs`），确认符合下列合同；缺少插件时报告桌面会话无法经投递箱接收，不抢锁或新建替代任务。

本包 `scripts/relay.py` 可直接 list/send/task/status，不依赖原生 `send.mjs` 路径。默认目录由 `DSH_HOME` 解析为其 `inbox` 子目录，未设置则使用当前用户主目录下 `.dsh/inbox`；可通过 `--dir` 指定维护方确认的实际目录。

## 请求

向已有会话（`model`、`reasoningEffort` 可选，默认不传时保持原行为）：

```json
{"sessionId":"session-example","text":"用户已授权的正文","mode":"queue","id":"codex-example-001","from":"codex","model":"deepseek-flash","reasoningEffort":"low"}
```

新建/复用工作区并创建会话（要求宿主索引 `capabilities` 包含 `task`）：

```json
{"kind":"task","workspace":"/abs/existing/dir","title":"任务标题","text":"用户已授权的正文","mode":"queue","id":"codex-task-001","from":"codex","model":"deepseek-flash","reasoningEffort":"low"}
```

`id` 同时是幂等键和文件名，限制为安全字母/数字/点/下划线/连字符，不含路径或 `.`/`..`。原子发布完整 JSON，不让宿主读到半文件。默认 text 上限 200000 UTF-8 字节。`task` 的 `workspace` 必须是已存在目录的绝对路径，`title` 可选且非空时不超过 500 字符，`mode` 只能是 `queue`。

`model` 可选，为 DSH 当前模型目录中的模型 id 或 `provider/model`；`reasoningEffort` 可选，规范化为小写（DSH 0.4 当前 DeepSeek 模型目录支持 `off`、`low`、`high`、`max`，实际以宿主查询到的模型目录为准）。请求设置这些字段前，`sessions.json` 的 `capabilities` 必须包含 `modelSelection`；否则 relay 返回 `unsupported-host` 且不发布请求。`relay.py` 在发布前校验语法，宿主在应用前校验模型/等级；不支持的值返回 `reason:"model-selection-failed"` 和明确 `code`（`unsupported-reasoning-effort`、`model-unavailable`、`ambiguous-model`、`model-selection-unsupported` 等），不会静默忽略。

## 回执

`receipts/<id>.json` 给出 `ok`/`accepted`/`sessionId`/`mode`/`from`，以及 `queuedBehindRunningTurn` 或 `code`/`reason`/`message`。`task` 回执还包含 `kind:"task"`、`workspaceId`、`workspacePath`、`title`、`textSha256`（以及标题设置失败时的 `warnings`）。请求了模型/等级时，回执包含 `requestedModelSelection`、成功后的实际 `modelSelection:{provider,model,reasoningEffort}` 和 `previousModelSelection`；失败时包含 `reason:"model-selection-failed"`、`code`、`message`，可用 `details.availableReasoningEfforts` 等字段。宿主用 Agent 的 per-Session 模型选择事件应用变更，不改全局默认或其它 Session；helper 会核对已有回执的请求值及成功回执的实际 `modelSelection`，不一致/缺失会报错。同一 id 已有回执时宿主不会再次投递、再次选模型或再次创建会话。

`rejected/<id>.json` 是被拒请求原件。`sessions.json` 给出 `generatedAt`/`count`/`capabilities`/`items`，其中 `items` 含 sessionId、cwd、origin、running 等；客户端应排除 `origin` 为 `subagent`/`side` 的条目。

原生 CLI 退出码：0 已投递，1 拒绝/失败，2 用法错误/等待超时。helper 同样约定 0=已接受，1=拒绝/错误，2=未就绪/超时/无回执/宿主不支持。退出码 2 不意味着请求从未投递，检查同 id 的回执和待处理文件。回执不证明任务完成。

正常流程：新任务优先用 `relay.py task`；已有会话先直接投递，得到 writer-held 后再走 `relay.py send`。锁是单写者保护；只有持有锁的宿主才能投向其活会话，不能用另一个宿主加载它。不要把“切换到另一个聊天”当作已经释放写锁。
