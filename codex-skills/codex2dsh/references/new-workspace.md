# 新建 DSH 工作区与开发会话

按主 [SKILL.md](../SKILL.md) 的分工规则判断需要新建 DSH 工作区/任务时执行；用户明确要求由 Codex 自己做时不要外派。用户指定目录时使用绝对路径；Git 任务先按项目规范准备 worktree/分支和指南，核对干净状态与单一负责人。建立 Codex worktree 不等于自动授权派发开发。

## 首选：桌面插件 task 请求（单宿主）

桥接插件 v0.2+ 在正在运行的 DSH 桌面宿主内提供 `task` 能力：宿主自己复用/注册工作区、创建会话、设置标题并 queue 投递首条消息。不需要另起 DSH Web 宿主，不需要认证 URL 或 Cookie，桌面侧栏会由该宿主直接更新。

前置检查：

- 已安装并启用本项目修复版 DSH 插件，桌面应用正在运行。
- `python3 scripts/relay.py list` 能读到 `$DSH_HOME/inbox/sessions.json`，且其 `capabilities` 包含 `task`。
- 任务正文已按 [review-handoff.md](review-handoff.md) 写明发送方、当前主管完整 UUID、修改范围、验收/验证、Git 负责人、交回条件与禁止项。

```sh
python3 scripts/relay.py task \
  --workspace '<已存在目录的绝对路径>' \
  --title '<用户授权的任务标题>' \
  --text-file '<任务正文文件绝对路径>' \
  --id '<稳定唯一的任务 id>' \
  --model 'deepseek-flash' \
  --reasoning-effort 'low' \
  --timeout 30
```

helper 会原子发布 `{kind:"task", workspace, title, text, mode:"queue", id, from:"codex"}` 到 `$DSH_HOME/inbox/<id>.json` 并等待回执；`--model` / `--reasoning-effort` 可选，分别把 `model` / `reasoningEffort` 写入请求（默认不传保持原配置）。只有 `ok:true, accepted:true` 才算接受；回执带 `sessionId`、`workspaceId`、`workspacePath`、`textSha256` 和标题设置结果，指定模型/等级时还带实际 `modelSelection`（以及 `requestedModelSelection`、`previousModelSelection`）。保存这些 ID 与主管 UUID，后续续作走同一个 `sessionId`。`accepted` 不是完成，会话仍由桌面宿主承载。

同一逻辑任务重试必须复用同一 `--id`；同一 id 配不同正文/目录/标题会被 helper 或宿主拒绝。重复请求不会再次创建会话或再次投递。回执/请求未知时先 `relay.py status --id <同id>`，不要换 id 重试。

## 回退：独立 Web 宿主（旧版插件/不支持 task 时）

当桌面插件不可用、旧版没有 `task` 能力或用户明确要求独立宿主时使用 `scripts/new_task.py`。这条流程已在 DSH `0.2.0-rc.2` 实测；DSH 0.4 的内部 RPC 仍按 [直连宿主](direct-host.md) 核对参数/返回形状后再用，不保证跨版本稳定。`new_task.py` 不支持 `--model`/`--reasoning-effort`，不要用独立宿主回退声称已设置 Low。

### 确定授权与目录

- 查会话列表确认是否已有原开发任务；续作回原会话；新建任务已授权且存在同目录会话时，可复用工作区注册但不要替换/接管旧会话。
- 不要修改旧线上仓库；不要为绕过已有会话锁建替代任务。
- 读取 Codex 自己当前主管 UUID 并写入任务正文。非 Git 写作/测试无需虚构 PR 交回。

### 准备正常认证的宿主

优先复用当前已授权且可正常认证的独立宿主。桌面私有端口不能作为已授权连接，禁止拿签名 secret 伪造认证。

没有可用宿主时，只启动自己的 CLI web：loopback、`--no-open`、经检查空闲的端口（可 `--port 0` 并读取实际打印地址），标准输出/错误写入 0700 临时目录中的 0600 私有日志。按 [直连说明](direct-host.md) 从日志解析正常打印的认证 URL，写 0600 `auth-url.txt`，不要将 token 打印到工具输出/提交。认证只用于本机宿主，Cookie 只留 helper 内存。

启动前核对该宿主的模型/插件路由与用户选用开发 Agent 一致：独立 web profile 与桌面可能不同，默认 web 可能缺 Key。必要时使用用户已授权的无凭据元数据临时 patch；不要复制 Key 或改全局默认模型。CLI 版本/路由/认证不成立时先报告，不能创建会话后冒称可正常开发。

将自己的宿主 PID、端口、启动参数（不含 token）、工作目录、私有日志位置记录在任务观察信息。派发被接受后**必须让承载任务的宿主继续运行**；不把 finally 结束脚本当作关闭宿主的理由。任务完成再关自己的进程；未完成转交时保留宿主与可续接观察信息，不停止桌面或用户服务。

### 原子阶段记录与创建脚本

脚本 `scripts/new_task.py` 对已正常启动的宿主执行：

1. `workspace/create` 注册已有目录，保存 workspaceId 和 created 标记；`created:false` 表示已存在注册，不证明旧会话可接管。
2. `session/create` 新建一条任务，立即保存 sessionId。
3. `session/rename` 设置用户授权的任务标题。
4. `session/list` 核对新 sessionId/cwd，排除 subagent。
5. `session/prompt` 以稳定 requestId、queue 派发正文，自动在前面加入明确主管 UUID；保存接受回执。

```sh
python3 scripts/new_task.py \
  --auth-url-file "$private_auth_url_file" \
  --workspace "$authorized_workspace" \
  --title "$authorized_task_title" \
  --text-file "$task_prompt_file" \
  --supervisor-thread "$supervisor_thread_uuid" \
  --request-id "$stable_request_id" \
  --state-file "$private_task_state_file" \
  --branch "$expected_git_branch"
```

普通非 Git 目录省略 `--branch`。所有值来自本次已确认任务；不能执行模板占位符或复用其他任务的 state。状态文件放 Git 工作区外 0700 私有目录，原子 0600 写入，包含任务身份、文本 hash、各阶段 ID 和回执，不包含 token/Cookie/Key。

同一逻辑任务重跑须复用相同 state、正文、requestId、接收人。已完成阶段不会重建，accepted 返回 already-accepted。每次创建/投递前先记 pending；超时、进程退出或未解析响应会成为 unknown/pending，**停止重试**，根据 workspaceId/sessionId 和历史核对事实后人工协调，不能删 state/换 id 重新 create。明确 rejected 也保存并停止；writer-held 仅对同一已创建 session 按主 Skill 回退 relay，不再创建会话。

脚本从不启动/关闭宿主、不提交/推送 Git、不建立 Codex 对话、不改 DSH 配置或凭据。它验证回执，不保证任务最终成功或桌面显示。

## 观察、交回与验收

- 用 `session/list` 取得目标 `projections.asOfSeq`，再按 [直连说明](direct-host.md) 只读目标记录；记录在 `record.event`，读取 `assistant/message` 中 `type:text`、工具实际结果及 `turn/end`。独立核对实际文件/分支/提交/PR 与验证结果；`running:false` 不是完成证明。
- PR 开发交回通知应发明确主管 UUID，经 `dsh2codex` 去重后主管 review；发现问题按已授权范围交回原 session。
- 结束报告工作区路径、workspaceId、sessionId/标题、主管 UUID、requestId、接受/执行状态和宿主归属。不展示认证值。

机械验证：`python3 scripts/test_new_task.py`（独立宿主模拟）与 `python3 scripts/test_relay.py`（桌面 task 客户端）。这些测试不创建真实 DSH 开发会话。
