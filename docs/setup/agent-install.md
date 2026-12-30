# 安装入口（给 agent 执行）

你是来安装 orca-workflow 的 AI agent，这篇是唯一入口。按顺序执行，每步的「检查」通过了再做下一步。只在本文让你看别的文档时才去看。

装好的标准：doctor 没有 `fail`，Route 里的每个模型都真实请求成功，用户的项目通过 preflight。

## 规则

- **能自己做的直接做**，不用逐步请示。
- **这几件事必须停下来请用户做**：安装和登录 Orca、浏览器登录、输入 API key、在 Orca 设置里操作、管理员弹窗、重启电脑。说清楚点哪里、填什么，等用户说「好了」，你检查通过再继续。
- **不接触 key**：不要让用户把 key 贴进对话，不要读取、打印或代填 key。
- **不猜**：git 名字和邮箱、账号类型、项目路径都来自用户。
- **不覆盖用户已有的配置**：发现 claude 或 codex 已经接了别的厂商，先说明会改什么，用户同意后再改。
- 每一步都可以重复执行。中断后从第 0 步重新检查，已完成的跳过。

## 第 0 步：确认信息，选路线

用户的消息里应该有下面这些；缺了就**一次问完**：

| 信息 | 没说时 |
|---|---|
| 有哪些模型账号 | 必须问。GLM、Kimi、MiniMax、Qwen 还要问是国内版还是国际版、是套餐 key 还是按量付费 key |
| git 名字和邮箱 | 先看 `git config --global user.name` 和 `user.email`，没有再问 |
| 项目路径 | 用户没有项目就建一个 demo |
| 模型分工 | 用第 4 步的推荐 |
| 任务记录（Tracker） | 用本机文件（`files`），不需要 GitHub 账号 |
| Flow 进度插件 | 不装，结束时提一句可以装 |

按账号确定两个值，后面反复用到：

| 用户的账号 | 账号 id（`--accounts`） | 要装的 agent（`--agents`） |
|---|---|---|
| Claude Code 订阅 | `anthropic` | `claude` |
| Codex / ChatGPT 订阅 | `openai` | `codex` |
| GLM、DeepSeek、Kimi、MiniMax、Qwen、OpenRouter | `glm`、`deepseek`、`kimi`、`minimax`、`qwen`、`openrouter` | `pi` |

多个账号就合并。例如 Claude Code 订阅加 GLM：`--accounts anthropic,glm`，`--agents claude,pi`。

再按系统选路线：

- **Windows** → 改读 [windows.md](windows.md)，从头到尾照做，带上刚确定的两个值。不用回到本文。
- **macOS** → 继续往下。
- **原生 Linux** → 没有测试过，告诉用户目前只支持 macOS 和 Windows + WSL2，停止。

## 第 1 步：检查 Orca

```sh
orca --version        # 需要 1.4.316 或更高
orca status --json    # result.app.running 应为 true
```

- 找不到 `orca`，但 `/Applications/Orca.app` 存在：先运行 `export PATH="$PATH:/Applications/Orca.app/Contents/Resources/bin"` 再试。第 2 步的脚本会把它写进启动文件。
- App 不存在或没有运行：请用户从 https://www.onorca.dev/download 安装，打开并登录。

## 第 2 步：下载仓库，安装工具

先看是不是装过：

```sh
readlink ~/.claude/skills/flow ~/.agents/skills/flow
```

有输出说明已经装过，沿用那个仓库，后面的 `~/orca-workflow` 都换成它的路径。没有输出就 clone 到固定位置：

```sh
git clone https://github.com/allanpk716/orca-workflow.git ~/orca-workflow
```

然后运行安装脚本，`--agents` 用第 0 步确定的值：

```sh
bash ~/orca-workflow/scripts/bootstrap.sh --tracker files --agents <claude,pi> --name "<名字>" --email "<邮箱>"
```

它会装好 Node 22 和所选 agent、设置 git 身份（已有的不覆盖）、安装 flow 技能、设置默认 Tracker。

- `git` 不能用时，运行 `xcode-select --install`，请用户在弹窗里点「安装」。
- clone 或下载失败多半是网络问题：先重试，仍不行就问用户有没有代理。
- 用户选 GitHub 时把 `files` 换成 `github`，再按[逐步清单](manual-install.md)第 7、8 步安装 `gh` 并请用户登录。

检查：开一个新的登录 shell，每个命令都能找到，Node 是 22 或更高。

```sh
zsh -lc 'node --version; command -v orca claude codex pi'   # 只需要有你选的 agent
```

第 3 到第 5 步的命令都在 `~/orca-workflow` 目录里、用新的登录 shell 运行。

## 第 3 步：接入账号

先生成计划，账号 id 用第 0 步确定的值：

```sh
cd ~/orca-workflow
node skills/flow/flowctl.mjs setup plan --accounts <anthropic,glm> --json
```

按 `steps` 的顺序做。`actor` 是 `flow` 的你执行，`human` 的请用户做，`done` 的跳过。写入 Route 的那一步留到第 4 步。

检查：输出的 `warnings` 是空数组。有内容，说明某个账号没用上：每条写明是哪个账号（`provider`）、缺哪个 agent（`agent`）和安装命令（`command`）。回到第 2 步装好，再重跑本命令。不处理的话，这个账号的模型不会出现在 Route 里，各阶段由其他账号承担。

请用户做的时候，让用户**打开一个新的终端窗口**，运行对应的命令：

| 账号 | 用户在终端运行 | 检查 |
|---|---|---|
| Claude Code 订阅 | `claude`，按提示在浏览器登录，完成后退出 | 第 5 步 |
| Codex 订阅 | `codex login`，在浏览器登录 ChatGPT 账号 | `codex login status` |
| API key | `pi auth login <provider> --api-key`，粘贴 key 后回车 | `pi auth check --provider <provider>` |

常用的 `<provider>`：GLM Coding Plan 国内版 `zai-coding-cn`、国际版 `zai`；DeepSeek `deepseek`；MiniMax 国内版 `minimax-cn`；Kimi Coding `kimi-coding`。其他的看 [providers.md](providers.md)。

检查通过只代表填过，不代表 key 有效，第 5 步才会真正验证。

## 第 4 步：设置模型分工

用户没有特别要求时，写入推荐的 Route：

```sh
node skills/flow/flowctl.mjs setup routes --accounts <anthropic,glm> --write
```

用户指定了分工，就在推荐的基础上只改提到的 Stage，没提到的保留推荐值。Stage 有 5 个：`coordinator`（协调）、`design`（讨论）、`implement`（写代码）、`review`（审查）、`diagnose`（修 bug 时的诊断）。例如让 DeepSeek 写代码：

```sh
node skills/flow/flowctl.mjs routes set implement pi deepseek/deepseek-v4-pro high
```

模型名以 `orca agent models --agent <agent> --json` 的输出为准，不要凭记忆写。

检查：`node skills/flow/flowctl.mjs routes show` 和用户要求的一致。

## 第 5 步：验证

```sh
node skills/flow/doctor.mjs
node skills/flow/flowctl.mjs setup verify --smoke
```

`--smoke` 会对 Route 用到的每个 claude、codex、pi 模型真实请求一次。显示「未测」的不算通过：Claude 的第三方厂商变量只存在 Orca 设置里、当前终端读不到时，以及 Route 用到 dsh 时会出现。这时请用户按输出里的修法，在 Orca 里开一个对应会话发一句话，能正常回复才算这一项通过。

检查：doctor 没有 `fail`（`warn`、`skip` 可以继续）；`--smoke` 的每一项都是 `ok`，或者是「未测」但用户已在 Orca 里确认能正常回复（这时命令仍以退出码 1 结束，属正常）。失败时先照输出里的修法改，再查[排障表](troubleshooting.md)，然后整条重跑。**没有全部通过，不要告诉用户装好了。**

## 第 6 步：接入项目

项目必须是 git 仓库，并且至少有一个 commit。用户没有项目时建一个：

```sh
git init -b main ~/demo && cd ~/demo && echo demo > README.md && git add . && git commit -m init
```

用户的项目还不是 git 仓库时，先问过用户再初始化。然后在项目目录里运行：

```sh
node ~/orca-workflow/skills/flow/flowctl.mjs preflight
```

检查：通过，并且 Orca 里能看到这个项目。

## 第 7 步：安装进度插件（可选）

它在 Orca 右侧栏显示各项目的进度，只读。

```sh
node ~/orca-workflow/skills/flow/flowctl.mjs plugin install
```

第一次会给出权限清单和带 `--approve` 的命令，这是正常的。用户明确说过同意它的权限，就执行那条命令；没说过就先把清单给用户看。

## 第 8 步：告诉用户怎么开始

用几句话告诉用户：

1. 装了什么，每个阶段用哪个模型（`routes show` 的结果），有没有跳过或没通过的步骤。
2. 在 Orca 里打开项目，**新建**一个会话。已经开着的会话看不到新装的技能。
3. 输入一个小需求：Claude Code 用 `/flow <需求>`，Pi 用 `/skill:flow <需求>`，Codex 用 `$flow <需求>`。
4. 到自动打开的 Design session 标签页里讨论，确认后实现和审查会自动进行。
5. 随时输入不带参数的 `/flow` 看进度，最后用 `/flow merge <编号>` 合并。

返回：[安装参考](README.md) / [项目 README](../../README.md)。
