# 安装与配置总览

这篇给第一次安装 orca-workflow 的 AI agent 和新用户：先按账号情况选方案，再让 agent 读对应文档完成配置；人只做登录、输入 key 和 Orca 界面操作这类必须本人完成的事。

## 三层导航

| 层 | 文档 | 用途 |
|---|---|---|
| 第 1 层 | 本文 | 选方案、通用前置、给 agent 的 prompt、验收标准 |
| 第 2 层 | [new-user-pi.md](new-user-pi.md) | 方案 A：新用户只安装真 Pi，用国产模型 key |
| 第 2 层 | [subscriptions.md](subscriptions.md) | 方案 B：已有 Claude Code / Codex 官方订阅，可再加 GLM 等 key |
| 第 2 层 | [windows.md](windows.md) | Windows 从零安装：在 Windows 侧的 agent 准备 WSL2、Orca 主机和插件 |
| 第 3 层 | [providers.md](providers.md) | 每家厂商在 claude、codex、pi 上的接入方式和实测状态 |
| 第 3 层 | [slots.md](slots.md) | Orca 插槽规划、flow 使用的插槽、个人插槽示例 |
| 第 3 层 | [manual-install.md](manual-install.md) | 逐步人工清单，覆盖 macOS 与 Windows + WSL2 |
| 第 3 层 | [troubleshooting.md](troubleshooting.md) | 安装、认证、模型、版本和 WSL 排障表 |

## 怎么选方案

| 你的情况 | 推荐方案 |
|---|---|
| 只想装一个 agent，手上有 GLM / MiniMax / DeepSeek / Kimi / Qwen 等国产模型 key | 方案 A：只装 Pi（[new-user-pi.md](new-user-pi.md)） |
| 有 Claude Code 或 Codex 官方订阅（可以再加 GLM 等 key） | 方案 B（[subscriptions.md](subscriptions.md)） |
| 用 Windows | 先按 [windows.md](windows.md) 做，它已包含方案 A 的全部步骤 |
| 不想让 agent 代劳、要逐步自己做 | 逐步清单（[manual-install.md](manual-install.md)） |

不确定厂商细节时，先看 [providers.md](providers.md)；想知道某个 Orca 插槽能不能给 flow 用，看 [slots.md](slots.md)。

## 核心原则

配置可以交给 agent，但下面 4 类事必须由人做：

1. 安装并登录 Orca 桌面 App。
2. 完成浏览器登录：Claude Code 订阅用 `claude` 登录，Codex 订阅用 `codex login`，GitHub Tracker 用 `gh auth login`。
3. 输入 key：`pi auth login <provider> --api-key` 需要真终端，不能在 agent 会话里完成；codex 接第三方厂商时，由人把 `~/.codex/config.toml` 里的占位符换成真实 key。
4. 在 Orca 设置界面操作：claude 接第三方厂商时，把 `setup claude --provider <id>` 打印的环境变量粘贴到「设置 → Agents → Claude」；dsh 要设为 Chat 模式。

API key 绝不贴进对话、仓库或日志。agent 只能写非敏感配置和占位符；需要真实 key 时停下来告诉人去哪里填。

## 通用前置

- 已安装并登录 Orca 桌面 App。Windows 用户的 agent 和仓库都要在 WSL2 里，见 [windows.md](windows.md)。
- Node 22 或更高版本；推荐用 nvm 安装。
- 一个能正常打开的 agent 会话作为「安装员」。方案 A 用 Pi，方案 B 用 Claude Code、Codex 或 Pi。

安装员负责 clone 仓库、运行 `./install.sh`、执行 `flowctl setup` 子命令、验证并写 Route table。它遇到上面 4 类人工事项时必须停下来。

## 给 agent 的通用 prompt 模板

把下面的模板贴给 Orca 里的安装员，替换 `<…>`；文件 Tracker 不需要 GitHub 账号和 `gh`。Windows 用 [windows.md](windows.md) 末尾的 prompt。

> 请安装并配置 orca-workflow：https://github.com/allanpk716/orca-workflow 。先读 docs/setup/README.md 和与我情况对应的方案文档，然后照做。clone 后运行 `./install.sh`；配置 agent 和模型用 `flowctl setup` 的子命令：先 `setup plan --accounts <我的账号> --json`，再逐条执行其中的步骤。我的账号：<…>。git 名字 <…>，邮箱 <…>。Tracker：<文件 / GitHub>。规则：你能做的直接做；需要我登录、输入 key、在 Orca 设置里操作的步骤，停下来告诉我具体做什么，等我说“好了”再验证、继续；不要让我把 key 贴进对话。最后跑 `node skills/flow/doctor.mjs`、`setup verify --smoke`，并在我的项目 <路径> 里跑 preflight。

在仓库根目录执行命令时，完整写法是 `node skills/flow/flowctl.mjs setup …`。后文为了简短，只写 `setup …`。

## flowctl setup 子命令

| 命令 | 谁执行 | 作用 |
|---|---|---|
| `setup detect [--json]` | agent | 探测已安装 agent、当前 backend、模型目录、Pi 版本和登录状态 |
| `setup plan --accounts <ids> [--json]` | agent | 生成配置计划；每步标出 `flow 自动做`、`需要你做` 或 `无需操作`，需要时给出命令 |
| `setup codex --provider <id> [--model …] [--yes] [--json]` | agent | 写 codex 非敏感配置；第三方 key 留占位符，人自己替换 |
| `setup claude --provider <id> [--json]` | agent | 只打印要粘贴到 Orca 设置的环境变量，不直接修改 Orca |
| `setup pi --provider <id> [--json]` | agent | 打印 Pi 登录步骤；真实 key 由人在终端输入 |
| `setup routes --accounts <ids> [--write] [--json]` | agent | 生成推荐 Route table；`--write` 前会校验 |
| `setup verify [--smoke] [--json]` | agent | 检查配置；`--smoke` 对每条 Route 发真实请求 |

人自己操作时可以用 TTY 向导：`node skills/flow/flowctl.mjs setup`。账号 id 以 `skills/flow/providers.json` 为准，当前包括：`anthropic`、`openai`、`glm`、`kimi`、`minimax`、`qwen`、`deepseek`、`openrouter`。

## 验收

全部配置完成后必须满足：

1. `node skills/flow/doctor.mjs` 没有 `fail`；`ok`、`warn`、`skip` 可以继续。
2. `node skills/flow/flowctl.mjs setup verify --smoke` 每条 Route 都是 `ok`。第一次开 Flow 前必跑，因为它会发真实请求，能发现 key、余额、区域和协议问题。
3. 在目标仓库运行 `node ~/orca-workflow/skills/flow/flowctl.mjs preflight` 并通过。
4. 开一个新的 agent 会话，确认 flow 技能已经加载。

## 在各 agent 里调用 flow

| Agent | 命令 |
|---|---|
| claude | `/flow <需求>` |
| codex | `$flow <需求>` |
| pi | `/skill:flow <需求>` |

Pi 从 `~/.agents/skills` 加载技能；`./install.sh` 会把 flow 技能链接到那里。2026-12-25 实测：Pi 里 `/skill:flow help` 可用，全部 Stage（含 Coordinator）跑在 Pi 上的 Flow 能正常推进。

改 Route：`/flow routes`（Pi 里是 `/skill:flow routes`，codex 里是 `$flow routes`），也可以直接说「review 用 sonnet high」。升级：`/flow upgrade`。

返回：[项目 README](../../README.md)。
