# 逐步人工安装清单

这篇给不想让 agent 代劳的用户，以及想逐步核对的 Windows + WSL2 用户（Windows 首次安装优先看 [windows.md](windows.md)，更短，有脚本）：从 Orca、Node、agent CLI 到 Route 和验收逐步完成安装；macOS 与 Ubuntu 24.04 WSL2 都适用，原生 PowerShell/cmd 不支持。

## 逐项安装清单

每个步骤都用 `[人工]` 或 `[agent]` 标明执行者。人工步骤固定包含「Agent 告诉用户 / 用户做 / 确认」三段；agent 遇到 `[人工]` 必须停下来，等用户说「好了」再验证并继续。

#### 启动顺序

人先完成第 0 组 `[人工]` 事项：安装并启动 Orca；在 Windows 上还要运行 `wsl --install -d Ubuntu-24.04`，把这个发行版加入 Orca for Windows 的 WSL2 host，并在 WSL host 里先准备一个能用的 agent CLI。Orca 1.4.316 不会部署 agent CLI；第一个 codex 会话需要 Node、codex 和 provider 配置。可以先在普通 WSL shell 里运行 Step 4 的命令、`npm install -g @openai/codex`，并按 Step 12 手工完成配置和 key，再打开 agent。

然后人在 Orca 里打开一个 agent（WSL 必须打开属于该 WSL2 host 的 terminal），把本文交给它。agent 从 Step 3 接手，先验证已完成的 prerequisite，不重复执行。Step 2 之后的所有命令都在这个 agent 的 shell 里运行。

### Step 1. [人工] 安装并启动 Orca App

Agent 告诉用户：安装并启动 Orca；orca-workflow 要通过 Orca terminal 启动 agent，我无法替你安装或登录桌面 App。

用户做：下载并安装当前平台的 Orca，按提示登录，保持 App 运行。

确认：macOS 在新 terminal 运行 `orca --version` 并看到版本；Windows 先确认 Orca 窗口已打开并登录，Step 2 之后在属于 WSL2 host 的 terminal 里再运行 `orca --version`。

### Step 2. [人工] 创建 Ubuntu-24.04 WSL2 发行版并加入 WSL2 host（仅 WSL）

Agent 告诉用户：我需要 Ubuntu 24.04 WSL2 host 才能运行命令；Orca for Windows 1.4.316 没有 CLI 能创建它或添加 host。

用户做：在管理员 PowerShell 运行 `wsl --install -d Ubuntu-24.04`；如需重启就重启。从 Windows 开始菜单启动 Ubuntu，按提示创建默认 Linux 用户；若默认发行版不是它，运行 `wsl --set-default Ubuntu-24.04`。然后在 Orca for Windows 里把这个发行版添加为 WSL2 host。

确认：`wsl -d Ubuntu-24.04 -- uname -m` 输出架构，并且 Orca 的 host 列表显示 Ubuntu-24.04 WSL2 host。

### Step 3. [agent] Clone orca-workflow 并设置仓库 hook（WSL）

WSL 使用 Linux home 目录；不要 clone 到或移动到 `/mnt/c`。macOS 在目标仓库位置运行同样的命令。

```sh
cd ~
git clone https://github.com/allanpk716/orca-workflow.git
cd ~/orca-workflow
git config core.hooksPath .githooks
```

### Step 4. [agent] 安装 Node 22（macOS 和 WSL）

macOS 和 WSL 都使用 nvm，避免管理员密码或 sudo。不要使用 Ubuntu apt 的 `nodejs`，它会装 Node 18.x。

```sh
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
. "$HOME/.nvm/nvm.sh"
nvm install 22
node --version    # must print v22 or later
```

macOS 和 WSL 都可以改为运行 `bash scripts/bootstrap.sh --tracker files --agents pi`：它装 Node 22 和所选 agent（`pi`、`claude`、`codex`），并写好非交互 shell 的 PATH。nvm 官方脚本只写 `~/.bashrc`，Ubuntu 的非交互 shell 会提前退出，仍然可能用到 `/mnt/c` 下的 Windows 版 `node` / `pi`。

### Step 5. [人工] 确定 Route 方案

Agent 告诉用户：我会先根据你的账号生成 setup 计划；如果你没有让 plan 覆盖的账号，再回到旧的 `routes init` 预设。预设只有 `claude`、`codex`、`mixed` 三种。

Agent 先做：

```sh
node skills/flow/flowctl.mjs setup plan --accounts <ids> --json
```

用户做：确认推荐 Route，或告诉 agent 要替换哪个 Stage；如果确实要用预设，确认 `claude`、`codex` 或 `mixed`，并按需要给出 codex provider 和 model id。只有一个已配置模型时可以使用目录默认模型。

确认：用户重复确认的账号 / 预设、provider 和模型；agent 记录后在后续步骤使用。

确认后，agent 按 plan 里的步骤继续；plan 给出 `setup routes --accounts <ids> --write` 时直接执行它，写入前 flow 会校验 Route。

后备命令：

```sh
node skills/flow/flowctl.mjs routes init <preset> [--codex-model <id>]
```

### Step 6. [人工] 安装并登录 Claude Code（claude / mixed）

Agent 告诉用户：所选方案使用 Claude Code。请安装 CLI 并完成浏览器登录；我无法替你完成浏览器登录。

用户做：未安装时运行 `npm install -g @anthropic-ai/claude-code@latest`，不要用 sudo；然后运行 `claude` 并完成浏览器登录。纯 codex 方案可跳过。

确认：`claude --version` 输出版本，且 `orca agent models --agent claude --json` 返回模型目录。

### Step 7. [agent] 安装命令行工具

安装 GitHub CLI。所选方案使用 codex 时，在 Node 22 激活后运行 `npm install -g @openai/codex`。macOS 有 Homebrew 时运行 `brew install gh`；没有 Homebrew 时用下面的 zip。WSL 把 `gh` 安装到 `~/.local/bin`，不用 sudo；Linux tarball 只适用于 WSL。Ubuntu 默认 `~/.profile` 会在新 login shell 加入 `~/.local/bin`，当前 shell 需要手动 export。仓库和工具都留在 WSL，不放 `/mnt/c`。

```sh
# WSL only: the Linux tarball does not run on macOS.
GH_VERSION=2.108.0
case "$(uname -m)" in
  x86_64) GH_ARCH=amd64 ;;
  aarch64) GH_ARCH=arm64 ;;
  *) echo "unsupported gh architecture: $(uname -m)" >&2; exit 1 ;;
esac
mkdir -p "$HOME/.local/bin"
curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${GH_ARCH}.tar.gz" \
  -o "/tmp/gh_${GH_VERSION}_linux_${GH_ARCH}.tar.gz"
tar -xzf "/tmp/gh_${GH_VERSION}_linux_${GH_ARCH}.tar.gz" -C /tmp
install -m 0755 "/tmp/gh_${GH_VERSION}_linux_${GH_ARCH}/bin/gh" "$HOME/.local/bin/gh"
rm -rf "/tmp/gh_${GH_VERSION}_linux_${GH_ARCH}" \
  "/tmp/gh_${GH_VERSION}_linux_${GH_ARCH}.tar.gz"
export PATH="$HOME/.local/bin:$PATH"
```

```sh
# macOS without Homebrew: the release zip needs no sudo.
GH_VERSION=2.108.0
case "$(uname -m)" in
  x86_64) GH_ARCH=amd64 ;;
  arm64) GH_ARCH=arm64 ;;
  *) echo "unsupported gh architecture: $(uname -m)" >&2; exit 1 ;;
esac
mkdir -p "$HOME/.local/bin"
curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_macOS_${GH_ARCH}.zip" \
  -o "/tmp/gh_${GH_VERSION}_macOS_${GH_ARCH}.zip"
unzip -oq "/tmp/gh_${GH_VERSION}_macOS_${GH_ARCH}.zip" -d /tmp
install -m 0755 "/tmp/gh_${GH_VERSION}_macOS_${GH_ARCH}/bin/gh" "$HOME/.local/bin/gh"
rm -rf "/tmp/gh_${GH_VERSION}_macOS_${GH_ARCH}" \
  "/tmp/gh_${GH_VERSION}_macOS_${GH_ARCH}.zip"
for profile in "$HOME/.zprofile" "$HOME/.profile"; do
  grep -q '\$HOME/.local/bin' "$profile" 2>/dev/null || \
    printf '\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$profile"
done
export PATH="$HOME/.local/bin:$PATH"
```

```sh
node --version    # must print v22 or later
codex --version   # needed for the codex and mixed Route presets
zsh -lc 'command -v gh && gh --version'  # on macOS, in a fresh login shell
bash -lc 'command -v gh && gh --version'  # on WSL, in a fresh login shell
```

如果 agent shell 的 PATH 在 `~/.local/bin` 存在前已被固定（Claude Code 的 shell snapshot 会这样），重启 agent 会话，或在之后每个调用 `gh` 的命令前运行 `export PATH="$HOME/.local/bin:$PATH"`。

### Step 8. [人工] 用设备码登录 GitHub CLI

Agent 告诉用户：只有仓库使用 GitHub Tracker 时才需要 GitHub 登录；File mode 跳过本步。否则我会启动 device-code 登录并停下等你授权。

用户做：运行 `gh auth login`；选择 GitHub.com、HTTPS、Login with a web browser，打开输出 URL、输入设备码并批准。之后运行 `gh auth setup-git`，让 HTTPS Git push 使用 gh 凭证。

确认：`gh auth status` 显示账号已登录。

### Step 9. [人工] 提供 git name 和 email

Agent 告诉用户：提交需要你选定的 git identity；请告诉我确切的 name 和 email，我会运行命令，不会自己编造。

用户做：提供 `user.name` 和 `user.email`（通常是 GitHub 登录名和账号邮箱）。

Agent 先做：未设置时运行 `git config --global user.name <name>` 和 `git config --global user.email <email>`。

确认：`git config --global user.name` 与 `git config --global user.email` 输出提供的值。

### Step 10. [agent] 选择并安装 mattpocock skills 源

`./install.sh` 找不到任何来源时会自动 clone 下面的固定 commit，所以本步通常可以跳过；只有自动 clone 失败或想先手工准备时才执行。

若 `~/.claude/plugins/installed_plugins.json` 存在，它必须包含 `mattpocock-skills@mattpocock`；否则使用 git checkout。`UPSTREAM` 固定已测试 commit。`install.sh` 接受两种来源，且拒绝覆盖 symlink target 上的真实文件；先把该文件移走再重跑。

```sh
mkdir -p ~/.agents
git clone https://github.com/mattpocock/skills ~/.agents/mattpocock-skills
git -C ~/.agents/mattpocock-skills checkout 5beb35b040e3de97e54fa9e386d7e42d15c295c2
```

### Step 11. [人工] 安装 Claude Code 插件（claude / mixed）

Agent 告诉用户：如果想让 skills 通过 Claude Code 安装，两个 `/plugin` 命令必须在 Claude Code 里交互执行；我无法替你运行 UI 命令。

用户做：在 Claude Code 里运行 `/plugin marketplace add mattpocock/skills` 和 `/plugin install mattpocock-skills@mattpocock`。使用 Step 10 的固定 checkout 时本步可跳过；纯 codex 方案也跳过。

确认：`~/.claude/plugins/installed_plugins.json` 列出 `mattpocock-skills@mattpocock`，或 `~/.agents/mattpocock-skills` 在 UPSTREAM sha。

### Step 12. [人工] 配置 codex provider 并写入 API key（codex / mixed；macOS / WSL）

Agent 告诉用户：API key 只能放进 `~/.codex/config.toml`；我会先写 Step 5 选定的非敏感配置和占位符，然后停下等你替换。下面的示例是智谱 GLM，但同样适用于其他 OpenAI 兼容 Responses provider。

Agent 先做：优先运行：

```sh
node skills/flow/flowctl.mjs setup codex --provider <id> --yes
```

它会备份并合并非敏感配置，写入 `<API_KEY>` 占位符和 `~/.codex/models.json`；真实 key 永远不进仓库或 models.json。仅当所选方案使用 codex 且当前 provider 不可用时才执行。

用户做：把 `~/.codex/config.toml` 里的 `<API_KEY>` 换成真实 key，然后运行 `chmod 600 ~/.codex/config.toml`。codex 也支持 `env_key`，但 Orca 1.4.316 的 `orcad` 不是从 login shell 启动，读不到 `~/.profile` / `~/.zprofile`，所以本清单使用 `experimental_bearer_token`。

确认：在新的 Orca terminal（WSL 要属于 WSL host）运行 `orca agent models --agent codex --json`，目录包含所选模型。

手写参考：`~/.codex/config.toml` 的顶层键必须放在第一个 `[table]` 之前：

```toml
model_provider = "zhipu"
model_catalog_json = "~/.codex/models.json"
check_for_update_on_startup = false

[model_providers.zhipu]
name = "ZAI"
base_url = "https://open.bigmodel.cn/api/v1"
wire_api = "responses"
experimental_bearer_token = "<ZAI_API_KEY>"
```

其他 provider 使用同样的 `[model_providers.<id>]` 结构：设置 `base_url` 为 Responses endpoint，`wire_api = "responses"`，`experimental_bearer_token` 为该厂商 key。`~/.codex/models.json` 示例：

```json
{
  "models": [
    {
      "slug": "glm-5.3",
      "display_name": "glm-5.3",
      "description": "Z.ai's latest flagship model",
      "default_reasoning_level": "max",
      "supported_reasoning_levels": [
        { "effort": "low", "description": "Light reasoning" },
        { "effort": "high", "description": "Enhanced reasoning" },
        { "effort": "max", "description": "Deep reasoning" }
      ],
      "shell_type": "shell_command",
      "visibility": "list",
      "supported_in_api": true,
      "priority": 1,
      "base_instructions": "",
      "supports_reasoning_summaries": true,
      "default_reasoning_summary": "none",
      "support_verbosity": false,
      "apply_patch_tool_type": "freeform",
      "truncation_policy": { "mode": "bytes", "limit": 10000 },
      "context_window": 1048576,
      "max_context_window": 1048576,
      "effective_context_window_percent": 95,
      "supports_parallel_tool_calls": true,
      "experimental_supported_tools": [],
      "input_modalities": ["text"]
    }
  ]
}
```

该示例使用智谱官方 Responses endpoint 和 codex 0.164.0 接受的完整 entry。`~/.codex/config.toml` 包含 key，必须保持私有。

### Step 13. [人工] 安装真 Pi 并登录（方案 A / Pi Route）

Agent 告诉用户：需要真 Pi 承担多厂商 Route 时，请安装 `@earendil-works/pi-coding-agent` 并在真终端登录；旧包 `@mariozechner/pi-coding-agent` 已弃用。我无法替你输入 key。

Agent 先做：确认 Node 22 已激活，然后运行：

```sh
npm install -g @earendil-works/pi-coding-agent
pi --version
```

用户做：逐家运行 `pi auth login <provider> --api-key`，在终端提示里输入 key。国内服务选择带 `-cn` 的 provider；GLM 使用 Coding Plan key。

确认：`pi --version` 是真 Pi 版本，`pi auth check --provider <provider>` 显示已存储。最终有效性仍以 Step 16 的 `setup verify --smoke` 为准。

### Step 14. [人工] claude 接第三方厂商（可选）

Agent 告诉用户：如果 claude 要接 GLM 等第三方厂商，我只能打印环境变量；粘贴和输入 key 必须在 Orca 设置里完成。这个配置会影响 Orca 里所有 claude 会话，Anthropic 官方订阅请保持变量为空。

Agent 先做：

```sh
node skills/flow/flowctl.mjs setup claude --provider <id>
```

用户做：打开 Orca「设置 → Agents → Claude」，粘贴输出的 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN` 占位符和 `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL`，并把占位符换成真实 key。

确认：新的 Orca claude 会话能读取模型目录，且 `setup verify --smoke` 中 claude Route 通过；显示「未测」时，在这个会话里发一句话，能正常回复即可。

### Step 15. [agent] 安装 workflow

在仓库根目录运行：

```sh
./install.sh
git config core.hooksPath .githooks
```

如果 Route table 缺失且 Step 5 没有生成写入方案，再运行：

```sh
node skills/flow/flowctl.mjs routes init <preset> [--codex-model <id>]
```

`install.sh` 幂等，会创建 `~/.claude/skills/flow`、`~/.agents/skills/flow` 和选定 mattpocock-skills 源的用户级 symlink。它不创建 Route table；缺失时打印 Step 5 的决策和 `routes init` 后备命令。`routes show` 已有表时跳过。TTY 下它还会询问默认 Tracker：推荐 File tracker，也可选 GitHub 或跳过；详见[使用手册](../usage.md)的「File tracker (no GitHub)」。

### Step 16. [agent] 运行环境检查与真实冒烟

doctor 只读探测 Node、git identity、GitHub `gh` auth（仅 GitHub mode）、Orca CLI、skill 安装、Route table、codex model catalog 覆盖和 UPSTREAM pin。它不修改状态，并为每个项目打印修法；`ok`、`warn`、`skip` 可以继续，`fail` 必须先修。
WSL 的非交互 shell 还要能找到 `~/.orca/cli/bin` 里的 Orca CLI；找不到时优先通过 Orca 的 WSL terminal 运行，或把它加入登录 shell 启动文件。

```sh
node skills/flow/doctor.mjs
node skills/flow/flowctl.mjs setup verify --smoke
node skills/flow/flowctl.mjs version
node skills/flow/flowctl.mjs routes show
node --test 'test/*.test.mjs'
```

`setup verify --smoke` 会对 Route 用到的每个 claude、codex、pi 模型真实请求一次；第一次开 Flow 前必跑。显示「未测」的不算通过，按输出里的修法手动确认。

### Step 17. [agent] 在目标仓库运行 preflight

在将要使用 Flow 的目标仓库里，运行绝对路径的 flowctl：

```sh
node ~/orca-workflow/skills/flow/flowctl.mjs preflight
```

它会复查 Orca、`gh`（仅 GitHub mode）、symlink、每条 Route 与模型目录的匹配，向 Orca 注册仓库并创建 Flow label。每项失败都会打印修法。`/flow` 变成可用技能前需要开新 agent 会话；codex 0.164.0 不识别 slash 形式，用 `$flow …`。

### Step 18. [agent] 把仓库留在 WSL（WSL）

workflow 仓库、目标仓库、工具链和 agent 都放在 WSL home 目录。`/mnt/c` 下的路径会拖慢 Git，并可能破坏 agent 进程。

Last verified: 2026-12-23, Ubuntu 24.04 on NUC10 and train3060, Orca for Windows 1.4.316, codex 0.164.0, orca-workflow 71c95cb (L0 740/740, doctor, preflight, file Tracker smoke `npm run file-smoke` passed on both; Flow panel plugin v0.4.0 read WSL Flows; findings in ADR 0006).

返回：[安装与配置总览](README.md) / [项目 README](../../README.md)。
