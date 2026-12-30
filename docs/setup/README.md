# 安装参考

这篇是安装文档的目录和命令参考。

- **想安装**：照[项目 README](../../README.md#安装)做，把那段 prompt 发给你的 agent。
- **你是负责安装的 agent**：读 [agent-install.md](agent-install.md)，不用读这篇。

## 文档目录

| 文档 | 什么时候看 |
|---|---|
| [agent-install.md](agent-install.md) | agent 执行安装的唯一入口 |
| [windows.md](windows.md) | Windows 从零安装，由上一篇转过来 |
| [manual-install.md](manual-install.md) | 不用 agent，自己一步步装 |
| [new-user-pi.md](new-user-pi.md) | 只有国产模型 key：为什么只装 Pi，怎么分工 |
| [subscriptions.md](subscriptions.md) | 有 Claude Code / Codex 订阅：怎么和其他 key 搭配 |
| [providers.md](providers.md) | 查某家厂商的接入方式、provider id、实测状态 |
| [slots.md](slots.md) | 想在 Orca 里另外保留个人用的 agent |
| [troubleshooting.md](troubleshooting.md) | 安装、登录、模型或 WSL 出错 |

## flowctl setup 子命令

| 命令 | 谁执行 | 作用 |
|---|---|---|
| `setup detect [--json]` | agent | 探测已安装 agent、当前 backend、模型目录、Pi 版本和登录状态 |
| `setup plan --accounts <ids> [--json]` | agent | 生成配置计划；每步标出 `flow 自动做`、`需要你做` 或 `无需操作`，需要时给出命令；账号因为没装对应的 agent 而用不上时，在 `warnings` 里警告并给出安装命令 |
| `setup codex --provider <id> [--model …] [--yes] [--json]` | agent | 写 codex 非敏感配置；第三方 key 留占位符，人自己替换 |
| `setup claude --provider <id> [--json]` | agent | 只打印要粘贴到 Orca 设置的环境变量，不直接修改 Orca |
| `setup pi --provider <id> [--json]` | agent | 打印 Pi 登录步骤；真实 key 由人在终端输入 |
| `setup routes --accounts <ids> [--write] [--json]` | agent | 生成推荐 Route table；`--write` 前会校验 |
| `setup verify [--smoke] [--json]` | agent | 检查配置；`--smoke` 对 Route 用到的每个模型发真实请求，测不到的显示「未测」 |

命令要在 orca-workflow 仓库目录运行，表里省略了前面的 `node skills/flow/flowctl.mjs`。

人自己操作时可以用 TTY 向导：`node skills/flow/flowctl.mjs setup`。账号 id 以 `skills/flow/providers.json` 为准，当前包括：`anthropic`、`openai`、`glm`、`kimi`、`minimax`、`qwen`、`deepseek`、`openrouter`。

## 技能装在哪

Pi 从 `~/.agents/skills` 加载技能；`./install.sh` 会把 flow 技能链接到那里。2026-12-25 实测：Pi 里 `/skill:flow help` 可用，全部 Stage（含 Coordinator）跑在 Pi 上的 Flow 能正常推进。

改 Route：`/flow routes`（Pi 里是 `/skill:flow routes`，codex 里是 `$flow routes`），也可以直接说「review 用 sonnet high」。升级：`/flow upgrade`。

返回：[项目 README](../../README.md)。
