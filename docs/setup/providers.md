# 厂商参考

这篇给正在决定账号怎么分配的 agent 和用户：查每家厂商在 claude、codex、pi 上的接入方式、provider id、区域、账号类型和实测状态。

## 总表

| 厂商 | 账号类型 | claude | codex | Pi provider id / 环境变量 | 状态 |
|---|---|---|---|---|---|
| Anthropic | Claude Code 订阅或 API key | 官方订阅，`claude` 浏览器登录 | 不适用 | `anthropic` / `ANTHROPIC_API_KEY` | providers.json `verified`；Pi 组合 `docs-only` |
| OpenAI | ChatGPT/Codex 订阅或 API key | 不适用 | 官方订阅，`codex login` | `openai` / `OPENAI_API_KEY` | providers.json 与 Pi 组合 `verified` |
| 智谱 GLM | Coding Plan key | `setup claude --provider glm` | `setup codex --provider glm` | 国内 `zai-coding-cn` / `ZAI_CODING_CN_API_KEY`；国际 `zai` / `ZAI_API_KEY` | `verified` |
| Kimi | Kimi Coding 或 API key | `setup claude --provider kimi` | `setup codex --provider kimi` | `kimi-coding`；API `moonshotai` / `moonshotai-cn` | `docs-only` |
| MiniMax | API key | `setup claude --provider minimax` | `setup codex --provider minimax` | 国内 `minimax-cn` / `MINIMAX_CN_API_KEY`（setup 默认）；国际 `minimax` / `MINIMAX_API_KEY`（用 `--model minimax=minimax/<模型>` 指定） | `docs-only` |
| Qwen（百炼） | Token Plan key | `setup claude --provider qwen`，需 workspace URL | `setup codex --provider qwen`，需 compatible URL | `qwen-token-plan`、`qwen-token-plan-cn`、`qwen-token-plan-individual`、`qwen-token-plan-individual-cn`；对应 `QWEN_TOKEN_PLAN_*_API_KEY` | `docs-only` |
| DeepSeek | API key | `setup claude --provider deepseek` | `setup codex --provider deepseek` | `deepseek` / `DEEPSEEK_API_KEY` | Pi 组合 `verified`（2026-12-25 本机经 Pi 冒烟和 design Stage 通过）；其余 `docs-only` |
| OpenRouter | API key | `setup claude --provider openrouter` | `setup codex --provider openrouter` | `openrouter` / `OPENROUTER_API_KEY` | `docs-only` |

Pi 的 `zai-coding-cn` / `zai` 走智谱 Coding Plan 端点，要用 Coding Plan key；codex 配方走通用端点 `https://open.bigmodel.cn/api/v1`。Kimi Coding、Qwen Token Plan 同理要用各自套餐 key；按量付费 key 与套餐 key 不一定通用，以 `setup verify --smoke` 的结果为准。

## claude 怎么接

运行：

```sh
node skills/flow/flowctl.mjs setup claude --provider <id>
```

它只打印环境变量，不直接修改 Orca。以 GLM 为例：

```text
ANTHROPIC_BASE_URL=https://open.bigmodel.cn/api/anthropic
ANTHROPIC_AUTH_TOKEN=<API_KEY>
ANTHROPIC_DEFAULT_OPUS_MODEL=glm-5.4
ANTHROPIC_DEFAULT_SONNET_MODEL=glm-5.3
ANTHROPIC_DEFAULT_HAIKU_MODEL=glm-5.3-flash
ANTHROPIC_DEFAULT_FABLE_MODEL=glm-5.4
```

把这段粘贴到 Orca「设置 → Agents → Claude」。注意：

- `ANTHROPIC_AUTH_TOKEN` 保持占位符输出，真实 key 由人在 Orca 界面输入，不要发给 agent。
- 这个配置会影响 Orca 里所有 claude 会话，包括手动打开的会话。
- Anthropic 官方订阅应清空这些变量，并在 Claude Code 里运行 `/login`。
- Qwen 的 base URL 与模型映射需要先替换 workspace 域名；OpenRouter 会额外打印 `ANTHROPIC_API_KEY=""` 的要求。

## codex 怎么接

运行：

```sh
node skills/flow/flowctl.mjs setup codex --provider <id> --yes
```

codex 只支持 `wire_api = "responses"` 的端点。第三方厂商使用：

```toml
model_provider = "<provider-id>"
+model_catalog_json = "~/.codex/models.json"

[model_providers.<provider-id>]
base_url = "<responses-endpoint>"
wire_api = "responses"
experimental_bearer_token = "<API_KEY>"
```

顶层 `model_catalog_json` 指向的自定义目录会整体替换 codex 内置目录；因此切换回官方 OpenAI 时要移除或注释掉它。
为什么用 `experimental_bearer_token`：Orca 的后台进程不是从登录 shell 启动的，读不到 `~/.profile` / `~/.zprofile` 里的 `env_key`。人把 `<API_KEY>` 换成真实 key 后运行 `chmod 600 ~/.codex/config.toml`。

官方 OpenAI 使用 `setup codex --provider openai`，然后人运行 `codex login`，不要设置 `model_catalog_json`。

## Pi 怎么接

安装：

```sh
npm install -g @earendil-works/pi-coding-agent
```

登录：

```sh
pi auth login <provider> --api-key
pi auth check --provider <provider>
```

`pi auth check` 只能确认 key 已填，不能替代 `setup verify --smoke`。Pi 模型 id 写成 `provider/model`，例如 `zai-coding-cn/glm-5.3`。Orca 后台进程不读登录 shell 的环境变量，因此推荐 `pi auth login` 存 key，而不是 `export`。

按量付费 GLM key 不适用于 `zai-coding-cn` / `zai`；需要在 `~/.pi/agent/models.json` 自定义 provider，参考 Pi 的 `docs/custom-provider.md`。

## 模型与状态

- 模型名不要凭记忆编。以 `orca agent models --agent <agent> --json` 的输出为准。
- `providers.json` 的 `status` 是仓库维护的实测状态：`verified` 表示已实测，`docs-only` 表示仅按厂商文档整理。
- `docs-only` 组合即使 Route 校验通过，也不代表工具调用、effort 映射或协议完全兼容；第一次开 Flow 前必须跑 `setup verify --smoke`。

返回：[安装与配置总览](README.md) / [项目 README](../../README.md)。
