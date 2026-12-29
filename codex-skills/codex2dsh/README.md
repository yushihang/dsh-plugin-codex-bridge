# codex2dsh

让主管 Codex（包括 Codex App）根据自身与 DSH（DeepSeek）的能力评估，把明确的独立实现、修复与验证任务交给 DeepSeek Harness（DSH），并可为目标 Session 指定实际模型与推理等级（例如 Low），最后把结果交回主管 review。

## 包含什么

- `codex2dsh/SKILL.md`：何时派发/何时自己完成、授权与身份、Session 复用及成本优化策略、按 Session 设置模型/推理等级、新任务与续作流程、回执与停止条件。
- `scripts/relay.py`：桌面投递箱客户端，支持 `list`、`send`（向已有会话）、`task`（让桌面宿主创建工作区/会话并投递首条任务）、`status`；`task`/`send` 均支持可选 `--model` 与 `--reasoning-effort`。
- `scripts/new_task.py`：旧版独立 Web 宿主直连流程（DSH 0.2 实测；0.4 需先核验内部 RPC）。
- `scripts/test_relay.py`、`scripts/test_new_task.py`：离线/模拟测试，不创建真实 DSH 任务、不调用模型。
- `references/`：交回约定、直连宿主、投递箱合同与新建流程。

## 推荐用法（Codex App → DSH 桌面）

1. 安装 DSH 桌面桥接插件（本项目 fork v0.2+，桌面应用保持运行），确认 `relay.py list` 可读索引且 `capabilities` 包含 `task`。
2. 把本目录复制到 Codex 的 skill 目录（通常是 `~/.codex/skills/codex2dsh`），保留脚本与 references。新建一个 Codex 对话让技能目录刷新。
3. 在 Codex 里直接提出任务或说“把这个任务交给 DSH 做”；Codex 会按 skill 的分工规则评估是否适合 DSH，并读取当前主管 UUID、准备任务正文，然后执行：

```sh
python3 scripts/relay.py task \
  --workspace '/abs/existing/dir' \
  --title '任务标题' \
  --text-file '/abs/task.md' \
  --id 'codex-task-001' \
  --model 'deepseek-flash' \
  --reasoning-effort 'low' \
  --timeout 30
```

桌面插件会在自己的宿主内复用/注册工作区、创建并命名会话，按可选参数为该会话设置实际模型与推理等级，然后以 `queue` 投递首条消息；回执 `ok:true, accepted:true` 并带回 `sessionId`/`workspaceId`，指定了模型参数时还带回实际 `modelSelection`。不需要另起 DSH Web 宿主或认证。之后 Codex 可用同一个 `sessionId` 与 `relay.py send --reasoning-effort low` 继续投递审查意见（只修改该会话），DSH 侧通过 `dsh2codex` 将结果交回原 Codex 对话。

## 模型与推理等级

- `--reasoning-effort`：DSH 0.4 当前 DeepSeek 模型目录支持 `off`、`low`、`high`、`max`（大小写不敏感）；宿主按实际模型目录校验，不支持的值（如 `minimal`）明确返回 `unsupported-reasoning-effort`。
- `--model`：DSH 模型 id（如 `deepseek-flash`、`deepseek-v4-pro`）或 `provider/model`；未传参数时保持原配置。
- 需要桌面插件在 `sessions.json` 的 `capabilities` 中声明 `modelSelection`；旧插件会被 helper 在发布前拒绝，不会假装 Low 生效。
- 设置只作用于目标 Session（项目/全局默认模型不变），沿用 queue、幂等 request ID、回执和单写者锁规则。

## 前提与兼容范围

- Python 3.10+（`relay.py` 使用标准库）。
- 首选路径：DSH 桌面桥接插件支持 `task` 能力（本项目 fork 已在 DSH 0.4.0-rc.1 桌面环境验证），DSH 桌面正在运行。
- 回退路径：独立 DSH Web 宿主 + `new_task.py`，已在 DSH 0.2.0-rc.2 实测；其他版本先核对 [直连宿主](references/direct-host.md) 的 RPC 形状。
- 回信：DSH 侧安装 `dsh2codex` 与本机支持 `codex queue --thread --message` 的 Codex CLI（ChatGPT/Codex App 自带）；用 `dsh2codex/scripts/notify.py --probe` 只读确认。
- 不自动合码、发布或扩展授权；`accepted` 只代表已接受，不代表任务完成。Windows 未支持（POSIX 文件发布/锁）。

## 运行与验证

在 Skill 安装目录运行：

```sh
python3 scripts/relay.py --help
python3 scripts/new_task.py --help
python3 scripts/test_relay.py
python3 scripts/test_new_task.py
```

## 许可证

MIT，见 `LICENSE`。不包含或授予 DSH、Codex、桥接插件及其他第三方组件的许可。
