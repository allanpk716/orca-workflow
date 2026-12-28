# 方案 A：新用户只安装 Pi

这篇给手上只有 GLM、MiniMax、DeepSeek、Kimi、Qwen 等国产模型 key 的新用户：只安装一个真 Pi agent，让每条 Route 使用不同厂商，避免为多家厂商维护多个 agent 配置。

## 为什么只装 Pi

| Agent | 厂商选择方式 | 适合方案 A 吗 |
|---|---|---|
| claude | 整个插槽只有一份环境变量配置，只能接一家厂商 | 不适合：一家 key 会占掉整个 claude |
| codex | `~/.codex/config.toml` 的 `model_provider` 按进程选，只能接一家厂商 | 不适合：一家 key 会占掉整个 codex |
| pi | 模型 id 是 `provider/model`，每条 Route 可以选不同厂商 | 适合：一个 agent 分摊多家 key |
| dsh | 固定接 DeepSeek | 只适合已有 dsh 且只用 DeepSeek 的补充场景 |

方案 A 推荐 Pi 当 Coordinator 和所有 Stage 的 Worker。同一个 Pi 插槽内可以切换厂商，Orca 也能通过 RPC 读取 Pi 的模型目录。

## 怎么装

照[项目 README](../../README.md#安装)做，账号写你有的 key。agent 会装好 Node 和 Pi，你只需要在终端里逐家输入 key：

```sh
pi auth login <provider> --api-key
```

常用 provider id：

| 厂商 | Pi provider id | 国内 / 国际 |
|---|---|---|
| 智谱 GLM Coding Plan | `zai-coding-cn` / `zai` | `zai-coding-cn` 为国内，`zai` 为国际 |
| MiniMax | `minimax-cn` / `minimax` | `minimax-cn` 为国内，`minimax` 为国际 |
| DeepSeek | `deepseek` | 同一 id |
| Kimi | `kimi-coding` 或 `moonshotai` / `moonshotai-cn` | Coding Plan 用 `kimi-coding`；API key 用 `moonshotai(-cn)` |
| Qwen | `qwen-token-plan-*` | `-cn` 后缀为国内 |

安装脚本会把 Pi 遇到限速（429）时的重试次数调到 10 次。国产 key 常限制并发，默认的 3 次不够，Flow 会停住。

更多 provider id 和环境变量见 [providers.md](providers.md)。

账号 id 写 `providers.json` 里的厂商 id，例如 `glm,minimax,deepseek`；Pi 登录 provider id 写 `zai-coding-cn`、`deepseek` 等。

## 推荐 Route

对 `--accounts glm,minimax,deepseek`，setup 会推荐（机器上没装 dsh 时；装了 dsh 的话 DeepSeek 会分给 dsh）：

```ini
coordinator = pi / zai-coding-cn/glm-5.3-flash / low
design      = pi / zai-coding-cn/glm-5.4 / high
implement   = pi / zai-coding-cn/glm-5.3 / high
review      = pi / deepseek/deepseek-v4-pro / high
diagnose    = pi / zai-coding-cn/glm-5.4 / high
```

这样分配的原因：

- **coordinator** 任务轻、频率高，用便宜模型并降低 effort。
- **design / diagnose** 交给判断力最强的厂商。
- **implement** 交给写代码性价比最高的厂商。
- **review 与 implement 用不同厂商**，交叉检查更容易发现实现错误。
- 多家厂商分摊并发和限速。

想再分散审查压力，可以把 review 换成 `pi / minimax-cn/MiniMax-M4 / high`。改 Route 可以在 Pi 会话里输入 `/skill:flow routes`，或直接说「review 用 MiniMax-M4 high」。

## 实测状态（2026-12-25）

- GLM 经 Pi 全流程实测通过，包括 Pi 当 Coordinator。
- DeepSeek V4 Pro 经 Pi 冒烟和 design Stage 通过。
- MiniMax 仅按文档整理；本机国内 key 余额不足，未测通。

更完整的厂商状态以 [providers.md](providers.md) 和 `skills/flow/providers.json` 为准。

## 常见坑

- Pi 的 `zai-coding-cn` / `zai` 走智谱 Coding Plan 端点，必须使用 Coding Plan key。按量付费 key 要在 `~/.pi/agent/models.json` 自定义 provider，见 Pi 的 `docs/custom-provider.md`。
- 国内 key 必须选带 `-cn` 的 provider；选错国内 / 国际服务常见结果是 401。
- `pi auth check` 只说明 key 已经填过，不说明 key 有效、有余额或模型可用；必须跑 `setup verify --smoke`。
- Orca 后台进程不读登录 shell 的环境变量。用 `pi auth login` 把 key 存进 Pi 自己的认证文件，不要依赖 `export`。

- `./install.sh` 会自动下载固定版本的 mattpocock-skills；网络不通时按它打印的命令手工 clone。

## 日常使用

在 Orca 里开 Pi 会话，输入：

```text
/skill:flow <需求>
```

返回：[安装与配置总览](README.md) / [项目 README](../../README.md)。
