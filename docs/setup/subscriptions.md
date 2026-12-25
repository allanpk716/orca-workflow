# 方案 B：官方订阅用户

这篇给已有 Claude Code 或 Codex 官方订阅的用户：让订阅承担判断或实现，把 GLM 等第三方 key 交给 Pi 或另一个插槽，避免把订阅额度浪费在低价值 Stage。

## 关键限制

claude 和 codex 各自整个插槽只能接一家厂商：

- claude 由 Orca「设置 → Agents → Claude」里的环境变量决定。
- codex 由 `~/.codex/config.toml` 的顶层 `model_provider` 决定，按进程选择，不按模型名切换。

因此，有 Anthropic 订阅就让 claude 保持官方并负责判断；codex 走 ChatGPT 订阅时，GLM 等第三方 key 交给 Pi。

## B1：Claude Code 订阅 + GLM key

claude 保持 Anthropic 官方负责判断，GLM 负责协调和实现。GLM 可以接在 Pi 上，也可以接在 codex 上：

装了真 Pi 时，`setup plan --accounts anthropic,glm` 推荐把 GLM 交给 Pi：

```ini
coordinator = pi / zai-coding-cn/glm-5.3-flash / low
design      = claude / opus / high
implement   = pi / zai-coding-cn/glm-5.3 / high
review      = claude / opus / high
diagnose    = claude / opus / high
```

作者本机用的是 codex 接 GLM（`setup codex --provider glm`），效果相同；以后买了 Codex 订阅，只需把 codex 切到 OpenAI（见 B2），GLM 的 Route 已经在 Pi 上就不用动：

```ini
coordinator = codex / glm-5.3-flash / low
design      = claude / opus / high
implement   = codex / glm-5.3 / high
review      = claude / opus / high
diagnose    = claude / opus / high
```

人要做的事：

1. 安装并登录 Orca。
2. 安装 Claude Code，运行 `claude` 并完成浏览器登录。
3. GitHub Tracker 需要 `gh auth login`；File tracker 可跳过。
4. 如果把 GLM 接到 codex：让 agent 运行 `setup codex --provider glm`，然后人把 `~/.codex/config.toml` 里的 `<API_KEY>` 换成真实 key。
5. 如果把 GLM 接到 Pi：人在终端运行 `pi auth login zai-coding-cn --api-key`。

可直接粘贴的 prompt：

> 请安装并配置 orca-workflow：https://github.com/allanpk716/orca-workflow 。先读 docs/setup/README.md 和 docs/setup/subscriptions.md 的 B1 方案。我有 Claude Code 官方订阅，另有 GLM key；claude 必须保持官方订阅。clone 后运行 `./install.sh`，先 `setup plan --accounts anthropic,glm --json`，再逐条执行。第三方 key 由我自己输入，不要让我贴进对话。最后跑 doctor、`setup verify --smoke`，并在 <目标仓库> 跑 preflight。

## B2：Claude Code 订阅 + Codex（ChatGPT）订阅 + GLM key

claude 保持官方；codex 用 ChatGPT 订阅，运行 `codex login` 登录；Pi 接 GLM。setup 对 `--accounts anthropic,openai,glm` 的推荐：

```ini
coordinator = pi / zai-coding-cn/glm-5.3-flash / low
design      = claude / opus / high
implement   = pi / zai-coding-cn/glm-5.3 / high
review      = codex / <codex 目录默认模型> / high
diagnose    = claude / opus / high
```

`<codex 目录默认模型>` 不要猜；用 `orca agent models --agent codex --json` 查看当前目录里的默认模型。这样 review 与 design、implement 都用不同厂商。

人要做的事：

1. 安装并登录 Orca。
2. Claude Code：安装后运行 `claude` 并完成浏览器登录。
3. Codex：运行 `codex login`，选择 ChatGPT 账号。
4. GitHub Tracker 需要 `gh auth login`。
5. Pi：在终端运行 `pi auth login zai-coding-cn --api-key` 输入 GLM key。

注意：codex 原来接 GLM 时，`setup codex --provider openai` 会把顶层 `model_provider` 切到 `openai`，并注释掉指向 GLM 目录的 `model_catalog_json`（该目录会整体替换 codex 内置目录）。改前先备份；原 `[model_providers.zhipu]` 表会保留，之后可以改回。

可直接粘贴的 prompt：

> 请安装并配置 orca-workflow：https://github.com/allanpk716/orca-workflow 。先读 docs/setup/README.md 和 docs/setup/subscriptions.md 的 B2 方案。我有 Claude Code 官方订阅、Codex ChatGPT 订阅和 GLM key；claude、codex 都必须保持官方订阅，GLM 交给 pi。codex 如仍接着 GLM，请先用 `setup codex --provider openai` 切回官方并保留备份，然后提示我用 `codex login` 登录。clone 后运行 `./install.sh`，先 `setup plan --accounts anthropic,openai,glm --json`，再逐条执行。key 由我自己输入。最后跑 doctor、`setup verify --smoke`，并在 <目标仓库> 跑 preflight。

## B3：只有 Claude Code 和 Codex 订阅

没有第三方 key 时，`setup plan --accounts anthropic,openai` 推荐：codex 订阅负责协调和实现，claude 订阅负责判断。`<codex 目录默认模型>` 在 `codex login` 并切到 OpenAI 后用 `orca agent models --agent codex --json` 查看；之前 setup 会留占位，不会写入。

```ini
coordinator = codex / <codex 目录默认模型> / low
design      = claude / opus / high
implement   = codex / <codex 目录默认模型> / high
review      = claude / opus / high
diagnose    = claude / opus / high
```

人要做的事：

1. 安装并登录 Orca。
2. Claude Code：运行 `claude` 并完成浏览器登录。
3. Codex：运行 `codex login` 登录 ChatGPT 账号。
4. GitHub Tracker 需要 `gh auth login`。

## 省订阅额度的变体

把 diagnose 或 review 交给 `pi / zai-coding-cn/...` 可以减少订阅消耗。设计建议留在 Claude Opus；判断质量下降的代价通常高于省下的额度。

想在 Orca 里另留一个「Claude Code + GLM」的个人插槽，见 [slots.md](slots.md)。

返回：[安装与配置总览](README.md) / [项目 README](../../README.md)。
