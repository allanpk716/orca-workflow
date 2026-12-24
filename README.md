# orca-workflow

orca-workflow is a thin workflow layer over Orca orchestration and the
mattpocock skills. It starts a Flow, routes each Stage to the chosen agent and
model, keeps progress in the selected Tracker and git, and stops for human decisions at
Gates. The vocabulary is in `GLOSSARY.md`; the design decisions are in
`docs/adr/`.

## 快速开始（5 分钟）

1. 安装并启动 Orca。
2. Clone 本仓库，进入仓库根目录，运行 `./install.sh`。
3. 运行 `node skills/flow/flowctl.mjs setup`：它只问“你有哪些账号或 key”，
   然后生成 codex 配置、Claude 环境变量、Pi 登录步骤和推荐 Route table。
4. 运行 `node skills/flow/doctor.mjs` 做只读体检。
5. 在 agent 会话里输入 `/flow <需求>` 开始第一个 Flow。

API key 只由用户填进本机文件或 Pi 的提示，绝不贴进对话、仓库或日志。

| 账号 | 默认分配到的 agent |
|---|---|
| Anthropic | claude |
| OpenAI | codex |
| GLM、Kimi、Qwen、DeepSeek、MiniMax、OpenRouter | 真 Pi 可用时走 pi；否则按实现性价比先填 codex，再填空着的 claude |
| DeepSeek（dsh 已安装且目录可用） | dsh |

## Install

The install checklist below is the manual-install reference for a fresh machine. It
covers macOS and Windows + WSL2 (Ubuntu 24.04); native PowerShell/cmd is
unsupported. Every step says whether the agent may run it or a human must act.
An agent running this README stops at every `[人工]` step and follows the three
fixed fields, then resumes from the next step.

#### Bootstrap order

The human first completes the step-0 group of `[人工]` actions: install and
start the Orca app; on Windows, also run `wsl --install -d Ubuntu-24.04`, add
this distribution as the WSL2 host in Orca for Windows, and bootstrap one
working agent CLI in the WSL host. Orca 1.4.316 does not deploy an agent CLI,
and a first codex session needs Node, codex, and its provider configuration.
In a plain WSL shell, run Step 4's commands, run
`npm install -g @openai/codex`, and create the Step 12 config and key by hand
before opening the agent. The
human then opens an agent in Orca (on WSL, in a terminal
belonging to that WSL2 host), hands it this README, and the agent takes over
from Step 3; it verifies already-completed prerequisites instead of repeating
them. Every command after Step 2 runs in that agent's shell.

### Step 1. [人工] Install and start the Orca app

Agent tells the human: "Install and start Orca, because orca-workflow launches
its agents through Orca terminals; I cannot install or sign in to the desktop
app for you."

Human does: download and install Orca for the machine's platform, sign in when
Orca asks, and leave the app running.

Confirm with: macOS: `orca --version` prints a version in a new terminal.
Windows: the Orca app window is open and signed in; recheck `orca --version`
after Step 2 in a terminal belonging to the WSL2 host.

### Step 2. [人工] Create the Ubuntu-24.04 WSL2 distribution and add the WSL2 host (WSL)

Agent tells the human: "I need an Ubuntu 24.04 WSL2 host before I can run any
command; Orca for Windows 1.4.316 has no CLI command that can create it or add
the host."

Human does: in an administrator PowerShell window, run
`wsl --install -d Ubuntu-24.04`; let Windows restart if it asks. Start Ubuntu
from the Windows Start menu, create the default Linux user when Ubuntu asks
for it, and if another distribution is the default run
`wsl --set-default Ubuntu-24.04`. Then add this distribution as the WSL2 host
in Orca for Windows.

Confirm with: `wsl -d Ubuntu-24.04 -- uname -m` prints an architecture, and
Orca's host list shows the Ubuntu-24.04 WSL2 host.

### Step 3. [agent] Clone orca-workflow and set the repository hook (WSL)

Use the WSL home directory; do not clone or move the repository under `/mnt/c`.
On macOS, run the same commands from the intended repository location.

```sh
cd ~
git clone https://github.com/allanpk716/orca-workflow.git
cd ~/orca-workflow
git config core.hooksPath .githooks
```

### Step 4. [agent] Install Node 22 (macOS and WSL)

Use nvm on macOS and WSL so installation needs no admin password or sudo.
Do not use Ubuntu's apt `nodejs`, which installs Node 18.x.

```sh
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
. "$HOME/.nvm/nvm.sh"
nvm install 22
node --version    # must print v22 or later
```

### Step 5. [人工] Pick the Route preset

Agent tells the human: "Please pick a Route preset: claude (all Claude; cheap
coordinator, Opus for judgment), codex (all codex with one model), or mixed
(codex coordinator/implement, Claude judgment). If you choose codex or mixed,
also tell me the codex provider and model id; the catalog default applies when
only one model is configured."

Human does: choose one of `claude`, `codex`, or `mixed` and, when needed, the
codex provider and model (cost and preference are the human's decision).

Confirm with: the human repeats the preset, provider, and model; the agent
records them and uses them in Steps 6, 7, 12, and 13.
For a new user who only knows which accounts they have, `node
skills/flow/flowctl.mjs setup` can ask that question and do these steps.

### Step 6. [人工] Install and sign in to Claude Code (claude/mixed)

Agent tells the human: "The chosen Route preset uses Claude Code. Please
install the Claude Code CLI and complete its browser sign-in; I cannot
complete the browser sign-in for you."

Human does: if Claude Code is not already installed, run
`npm install -g @anthropic-ai/claude-code@latest` without `sudo`, then run
`claude` and complete the browser sign-in. Skip this step for the `codex`
preset.

Confirm with: `claude --version` prints a version and
`orca agent models --agent claude --json` returns a model catalog.

### Step 7. [agent] Install the command-line tools

Install the GitHub CLI. When the chosen Route preset uses codex, also install
the codex CLI with `npm install -g @openai/codex` after Node 22 is active. On
macOS, run `brew install gh` when Homebrew is available; without Homebrew, use
the zip block below instead. On WSL, install `gh` into
`~/.local/bin` without `sudo` from GitHub's release tarball; that tarball
block is WSL-only. Ubuntu's default `~/.profile` puts `~/.local/bin` on the
PATH in new login shells; export the PATH in the current shell as shown
below. Keep the repository and tools in WSL, never on `/mnt/c`.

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

If the agent shell's PATH was fixed before `~/.local/bin` existed (Claude
Code's shell snapshot does this), restart the agent session or run
`export PATH="$HOME/.local/bin:$PATH"` before each later command that calls
`gh` by name (Steps 8, 14, and 15).

### Step 8. [人工] Authenticate GitHub CLI with the device code

Agent tells the human: "GitHub authentication is needed only when this
repository uses the GitHub Tracker. In File mode, skip this step. Otherwise I
will start the device-code login and stop while you authorize it."

Human does: run `gh auth login`; choose GitHub.com, HTTPS, and Login with a web
browser, then open the printed URL, enter the printed device code, and approve
it. Afterward run `gh auth setup-git` so HTTPS Git pushes use gh credentials.

Confirm with: `gh auth status` reports the account as logged in.

### Step 9. [人工] Provide git name and email

Agent tells the human: "Commits need your chosen git identity; please tell me
the exact name and email to use. I will run the commands and will not invent a
value."

Human does: provide the git `user.name` and `user.email` values (normally your
GitHub login name and the address associated with the account).

Agent does: run `git config --global user.name <name>` and
`git config --global user.email <email>` if they were not already set.

Confirm with: `git config --global user.name` and
`git config --global user.email` print the provided values.

### Step 10. [agent] Select and install the mattpocock skills source

If `~/.claude/plugins/installed_plugins.json` exists, it must list
`mattpocock-skills@mattpocock`; otherwise use a git checkout. The `UPSTREAM`
file pins the tested commit. `install.sh` accepts either source and refuses to
overwrite a real file at a symlink target; move such a file away and rerun.

```sh
mkdir -p ~/.agents
git clone https://github.com/mattpocock/skills ~/.agents/mattpocock-skills
git -C ~/.agents/mattpocock-skills checkout 5beb35b040e3de97e54fa9e386d7e42d15c295c2
```

### Step 11. [人工] Install the Claude Code plugins (claude/mixed)

Agent tells the human: "If you want the skills installed through Claude Code,
the two `/plugin` commands must be run interactively in Claude Code; I cannot
run that UI command for you."

Human does: in Claude Code, run `/plugin marketplace add mattpocock/skills`,
then `/plugin install mattpocock-skills@mattpocock`. This step is optional
when the fixed checkout from Step 10 is used, and it is skipped for the
`codex` Route preset.

Confirm with: `~/.claude/plugins/installed_plugins.json` lists
`mattpocock-skills@mattpocock`, or `~/.agents/mattpocock-skills` exists at the
UPSTREAM sha.

### Step 12. [人工] Configure the codex provider and write the provider API key (codex/mixed; macOS/WSL)

Agent tells the human: "Please put the API key only in
`~/.codex/config.toml`; I will write the non-secret configuration for the
provider and model chosen in Step 5 with a placeholder and stop while you
replace it. The example below uses Zhipu GLM, but the pattern works for any
OpenAI-compatible Responses provider."

Agent does: before the human edits the file, write the non-secret
`~/.codex/config.toml` with `<ZAI_API_KEY>` as the placeholder and write the
matching `~/.codex/models.json`; never put a real key in either file. Do this
only when the chosen Route preset uses codex and codex does not already have
a working provider.
The same merge, backup, and placeholder flow can be generated by `node
skills/flow/flowctl.mjs setup codex --provider <id>`.

Human does: replace `<ZAI_API_KEY>` in `~/.codex/config.toml` with the real
key, and run
`chmod 600 ~/.codex/config.toml`. Do not put a real key in the repository or
models.json. Codex also supports `env_key`, but Orca 1.4.316's `orcad` is
not started from a login shell, so `~/.profile`/`~/.zprofile` do not reach its
model probe; this checklist uses `experimental_bearer_token` instead.

Confirm with: in a new Orca terminal (on WSL, one in the WSL host),
`orca agent models --agent codex --json` returns a catalog containing the
chosen model.

In `~/.codex/config.toml`, put top-level keys before the first `[table]`:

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

Use the same `[model_providers.<id>]` shape for another provider: choose `<id>`,
set `base_url` to its Responses endpoint, set `wire_api = "responses"`, and set
`experimental_bearer_token` to that provider's key. In `~/.codex/models.json`,
define the catalog entries used by Routes:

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

The Zhipu example uses the official Responses endpoint
`https://open.bigmodel.cn/api/v1` and the full entry shape accepted by codex
0.164.0. Keep `~/.codex/config.toml` private; it contains the provider key.

### Step 13. [agent] Install the workflow

From the repository root:

```sh
./install.sh
# Run this only when the Route table is missing:
node skills/flow/flowctl.mjs routes init <preset> [--codex-model <id>]
git config core.hooksPath .githooks
```

`install.sh` is idempotent and creates user-level skill symlinks for
`~/.claude/skills/flow`, `~/.agents/skills/flow`, and the selected
mattpocock-skills source. It does not create a Route table. When the Route
table is missing it prints the decision from Step 5 and a `routes init`
command. The preset is already known by then, so run the `routes init` command
shown above; skip it when `routes show` reports an existing table. On a TTY it
also asks for the default Tracker: choose the File tracker (recommended), GitHub, or skip;
repository and global settings are described in “File tracker (no GitHub)”.
For a fresh machine, prefer `node skills/flow/flowctl.mjs setup`; the printed
`routes init` command remains the manual fallback.

### Step 14. [agent] Run the environment checks

The read-only doctor probes Node, git identity, GitHub `gh` auth (GitHub mode
only), the Orca CLI, skill installs, the Route table, codex model-catalog
coverage, and the UPSTREAM pin.
It changes nothing and prints a per-item fix. `ok`, `warn`, and `skip` are safe
to continue; `fail` must be fixed first.

```sh
node skills/flow/doctor.mjs
node skills/flow/flowctl.mjs version
node skills/flow/flowctl.mjs routes show
node --test 'test/*.test.mjs'
```

### Step 15. [agent] Run repository preflight

From the target repository that will use Flows, run
the absolute flowctl path:

```sh
node ~/orca-workflow/skills/flow/flowctl.mjs preflight
```

It rechecks Orca, `gh` (GitHub mode only), symlinks, and every Route against the model catalog,
registers the repository with Orca, and creates Flow labels. Every failure
prints its own fix. A new agent session is needed before `/flow` appears as a
skill. In codex, use `$flow …` instead of `/flow …`; codex 0.164.0 does not
recognize the slash form.

### Step 16. [agent] Keep the repository in WSL (WSL)

Keep the workflow repository, target repositories, toolchain, and agents in
the WSL home directory. Paths under `/mnt/c` slow Git and can break agent
processes.

#### Troubleshooting

| Symptom | Fix |
|---|---|
| Orca for Windows upgrades, but WSL still has old `orcad`/CLI versions | Orca does not automatically update the WSL-side deployment; manually deploy the Orca CLI/runtime into WSL and restart the WSL runtime |
| Orca for Windows `/S` silent install does not take effect the first time | end the `Orca.exe` and `orca-sidecar.exe` processes, then rerun the installer with `/S` |
| doctor warns `wsl-path-codex` (or `node`/`gh`/`git`), or codex fails with `Missing optional dependency @openai/codex-linux-x64` | WSL appends the Windows PATH, so a non-interactive shell can pick the Windows binary under `/mnt/c`; put the WSL install directory (for codex, `~/.npm-global/bin`) first on PATH, or set `[interop] appendWindowsPath=false` in `/etc/wsl.conf` |
| non-interactive shell cannot find `orca` (`~/.orca/cli/bin` is not on PATH) | run through the Orca WSL terminal where Orca adds `~/.orca/cli/bin`, or add it to the login-shell startup file |
| doctor or preflight reports a Route model or effort unavailable | choose a different preset/model or run `routes set` from `routes menu --json` |
| `check_for_update_on_startup` does not take effect | it is a top-level TOML key and must stay before the first `[table]` |

Last verified: 2026-12-23, Ubuntu 24.04 on NUC10 and train3060, Orca for Windows 1.4.316, codex 0.164.0, orca-workflow 71c95cb (L0 740/740, doctor, preflight, file Tracker smoke `npm run file-smoke` passed on both; Flow panel plugin v0.4.0 read WSL Flows; findings in ADR 0006).

### Uninstall

`./uninstall.sh`. `install.sh` and `uninstall.sh` are thin wrappers around
`flowctl install` / `flowctl uninstall`. Uninstall keeps the Route table and
removes only symlinks owned by this repository; there is no legacy cleanup
mode. New clones must run the `git config` command above so the pre-commit
hook runs the L0 tests and budget check.

## Route 格式与 Supported agent

Route table 的每一行写成 `agent / model / effort`，模型 id 里可以包含 `/`。例如把
实现 Stage 接到 pi 的智谱模型：

```ini
implement = pi / zai-coding-cn/glm-5.3 / high
```

旧写法 `codex/glm-5.3/high`（斜杠两侧不带空格）继续可用；`routes init` 和
`routes set` 写回时一律使用带空格的 ` / ` 格式。

flow 只支持 4 个 Supported agent：`claude`、`codex`、`pi`、`dsh`。Route 里写其他
agent（例如 kimi、qwen-code）会被拒绝，并提示改用 pi 接对应厂商。claude 和 codex
按整个 agent 接一家厂商（claude 走 Orca 设置里的环境变量，codex 走
`~/.codex/config.toml` 的 `model_provider`）；pi 的模型 id 写成 `provider/id`，
每条 Route 可以选不同厂商；dsh 固定接 DeepSeek。详见 ADR 0019。

## Worker 上限（max_workers）

在 Route table 里设置 `max_workers`，可以限制本机同时运行的 supervised Worker
数量：

```sh
node skills/flow/flowctl.mjs routes set max_workers 2
```

`max_workers` 必须是正整数；不写这一行时默认不限。要取消限制，编辑 Route table
并删除 `max_workers` 行。名额、排队标记和派发锁都放在
`$XDG_STATE_HOME/orca-workflow/`（未设置时为 `~/.local/state/orca-workflow/`），
只读本机 Orca 状态，因此 GitHub 和文件 Tracker 行为一致。

已知限制：手动派出的 supervised Worker 会占用名额，但 flowctl 拦不住它们；429
也可能来自请求速率或 token 速率限制，并发上限只能削峰。

## File tracker (no GitHub)

The File tracker stores Flow issues, tickets, comments, and labels in the
repository instead of GitHub Issues. It is for a single machine and a repository
that may have no remote at all. `gh` is not needed in file mode.

Choose the File tracker explicitly. During installation, choose a global default
Tracker: the File tracker (recommended) or GitHub, or skip and choose later. In a repository,
run `/flow tracker` to see the current Tracker and its source, then reply
with a number:

1. File tracker for this repository → `/flow tracker files`
2. GitHub for this repository → `/flow tracker github`
3. File tracker everywhere → `/flow tracker files --global`
4. GitHub everywhere → `/flow tracker github --global`

The setting is stored in git config as `flow.tracker`; option 1 or 2 writes it
for the repository, while option 3 or 4 writes the global default. `local` is
an alias for `files`: `/flow tracker local` writes `flow.tracker files`. A
repository setting overrides the global setting, and Flow commands ask you to
choose before they start a Flow when no setting exists.

The two File tracker options are recommended even when the repository's origin
is GitHub. You may switch Tracker kinds only when the old Tracker has no open
Flow issues; `/flow tracker files` / `/flow tracker github` refuses otherwise
and leaves the setting unchanged. Switching affects new Flows only and does not
import or move history
from the old Tracker.

File tracker data is kept under `<git-common-dir>/flow/`, which you can print
with `git rev-parse --git-common-dir`. It is plain, human-readable markdown and
JSON metadata, is not committed, and all worktrees in the repository share it.
When it creates its first issue and `next-id` does not exist yet, numbering
continues from the largest existing local or `origin` `flow-N` branch or `#N`
in the current branch's commit history; an existing `next-id` is used unchanged.

Use the `/flow issue new`, `/flow issue list`, `/flow issue show <ID>`,
`/flow issue comment`, and `/flow issue close` commands to work with file
tracker issues. In Next steps, Watch, and Gates, they are shown as
`/flow issue show <ID>` instead of a GitHub URL.

File mode changes the end of a Flow: there is no PR or CI Stage. Review
approval makes the Flow ready and `/flow merge <ID>` squash-merges it locally
into the base branch, then closes the Flow issue and cleans up the worktree.
File mode never pushes. If an `origin` remote exists, Flow fetches the base
branch only when it opens or rebases the Flow; without an `origin`, it uses the
local base branch directly.

The tradeoff is that this data lives on a single machine, has no backup, and is
not visible on a phone. It also has no PR review interface or CI. Deleting
`.git` or cloning the repository again loses the Flow records. See
[ADR 0013](docs/adr/0013-tracker-abstraction-and-local-mode.md) for the full
decision and risks.

## Recommended workflow

1. Keep one Watch tab open per repository with `/flow watch`; it redraws the
   grouped Next steps view every `watch_interval`, using the same numbers as
   `/flow`. It is read-only and uses no model. The Watch layout is
   narrow-screen first: groups are `【需要你处理】`, `【运行中】`, `【未接手】`,
   and `【等待中】` with counts, actions sit on their own `→ command` line, and
   every running Flow shows its stage bar (feature starts at 设计, fix at
   诊断), elapsed stage time, ticket progress, and Coordinator state. Every
   non-link line is capped at `min(terminal columns, 40)` display columns
   (CJK counts as 2), so nothing wraps on a phone; link lines stay clickable.
   Colors appear only on a TTY without `NO_COLOR`, and an empty list shows
   `无需操作`.
2. Start work with `/flow <description>`, `/flow fix <symptom>`, or
   `/flow #<issue>` for an issue listed as unclaimed. To hold an issue until a
   dependency closes, add `依赖: #N` to its body or a comment; unresolved
   dependencies put it in `等待中`.
3. Watch the list. When it shows something under “需要你处理”, run `/flow`
   and reply with that item’s number. The list uses 建议顺序: query failures
   first, then decisions and human work, broken PRs, merges, cleanup, and
   checks. The agent executes the command shown on that line.
4. When the list says `先 /flow merge … 再开`, merge that PR before starting an
   unclaimed issue. A new Flow worktree should be based on 最新 main.
5. Finish with `/flow stop watch`, or close the Watch tab.

## Orca panel plugin (optional)

The companion [flow-orca-plugin](https://github.com/allanpk716/flow-orca-plugin)
adds a sidebar panel to Orca that shows Flow status for **multiple
repositories** in one place — grouped by project, with stage progress, ticket
progress and waiting items, and a click that jumps to that project's
workspace. It is read-only: it renders the same state as `/flow` and never
runs a Flow command. Install it on the Orca host once its first version is
tagged: run `/flow plugin install` (first install asks you to approve Orca's
permission list). Upgrade it with `/flow upgrade plugin` — a version argument
rolls back — or run `/flow upgrade` to upgrade orca-workflow and the plugin
together, with each result reported independently. When an install or upgrade
needs new permissions, flowctl prints Orca's permission list and the exact
`--approve <fingerprint>` rerun command; confirm the list with your user
before rerunning it.

On Windows + WSL, the plugin commands never run orca inside WSL; they print
the PowerShell command to run on the Windows side. From plugin v0.4.0 it
also lists the projects of every connected WSL2 host and reads their status
by running `flowctl status --json` inside that distribution through
`wsl.exe`, so the Step 3 install in WSL is all it needs; no Windows-side
copy of orca-workflow is required. A WSL host that Orca has not connected
shows a "未连接" notice until Orca reconnects it.

The terminal Watch tab is not replaced by the panel. Mobile Orca cannot show
plugin panels, so on a phone keep watching progress with `/flow watch` in the
terminal.

## Flow commands

| Command | Purpose |
|---|---|
| `/flow` | Show Next steps in recommended order, clean up merged Flows, show waiting dependencies, and execute a numbered reply's displayed command. |
| `/flow <description>` | Start a feature Flow. |
| `/flow fix <symptom>` | Start a fix Flow. |
| `/flow #<issue>` | Adopt an open, unclaimed issue as a Flow. |
| `/flow setup` | Configure Supported agents, provider recipes, and the recommended Route table. |
| `/flow merge <ID>` | Preflight-check, squash-merge, and clean up a ready Flow. |
| `/flow resume <ID>` | Resume an interrupted, closed-PR, or conflicting-PR Flow. |
| `/flow stop <ID>` | Stop a Flow (`watch` is reserved for the Watch tab). |
| `/flow switch <handle>` | Switch to the Coordinator or Design session tab named by Next steps. |
| `/flow watch`, `/flow stop watch` | Open and close the read-only Watch tab. |
| `/flow routes` | Show and change Routes and intervals. |
| `/flow version` | Show the installed version. |

The entry skill implements every command above. It calls
`skills/flow/flowctl.mjs` relative to the skill directory; it is not installed
into `PATH`.

## Maintenance

The L2/L3 toy repository defaults to `/Volumes/Datas/orca/orca-workflow-toy`
(`allanpk716/orca-workflow-toy`, private). Prepare it with
`gh repo clone allanpk716/orca-workflow-toy /Volumes/Datas/orca/orca-workflow-toy`,
or export `FLOW_E2E_TOY_REPO=<another clone path>` on machines that keep it
elsewhere. L2/L3 preflight the clone and explain how to prepare it when the
path is missing; `npm run file-smoke` needs no toy repository. Verification layers:
`node --test 'test/*.test.mjs'` (L0), `npm run contract`, `npm run try -- <stage>` (L2),
`npm run smoke` (L3 GitHub), `npm run file-smoke` (L3 file mode), and
`node skills/flow/flowctl.mjs verify [base]`
(selects a layer from the diff; L2/L3 run one by one in a single background Orca tab).

Run `node --test 'test/*.test.mjs'` for L0 tests and
`node test/budget.mjs` for the budget check. Hard limits:

- Code (`skills/flow/flowctl.mjs`, `install.sh`, `uninstall.sh`): at most 5000
  lines total, with every line at most 120 Unicode characters. Keep one
  statement per line, except short guards such as `if (...) return x;`.
- Each `SKILL.md`: at most 150 lines.
- All markdown under `skills/`: at most 650 lines total (ADR 0018).

GitHub Actions runs the L0 tests and budget check on `ubuntu-latest` for every
PR and push to `main`; macOS remains covered by the local pre-commit hook.

When something goes wrong or a feature seems necessary, follow ADR 0004: first
delete something, second hand the rare case to a human Gate, and only last add
code or playbook text. Raising a limit requires an ADR first. Documentation is
limited to README, GLOSSARY, ADRs, and each skill's `SKILL.md`.

## Not doing

- 按依赖并行实现、每票子 worktree、票分支合回与冲突 Worker（M2，ADR 0004）。
- `/flow merge` 合并队列、合并前同步 main。
- 自动合并到 main、无人值守落地、自动拍板。
- 原生 Windows（PowerShell/cmd）；自建 claude 启动器（claude-glm、claude-flash）不做；claude 接第三方厂商改走 Orca 设置的环境变量（ADR 0019）。
- 按仓库覆盖 Route；Route 到期、迁移、已验证目录。
- 部署、上线、发版；成本统计（只列 Route 和耗时）；复盘（需要时手动用 retro）；wayfinder 地图与批量规划；看板。
- 本项目自己的 release 流程。
- MAINTAINING.md 一类经验文件；文档只有 README、GLOSSARY、ADR、各技能 SKILL.md（ADR 0004）。
