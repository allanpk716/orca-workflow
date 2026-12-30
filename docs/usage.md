# 使用手册

这篇给已经装好 orca-workflow 的用户：怎么推进一个 Flow、有哪些命令、怎么换模型、怎么选 Tracker。还没安装就先看[项目 README](../README.md)；词汇定义见 [GLOSSARY.md](../GLOSSARY.md)。

命令都按 Claude Code 的写法 `/flow …` 书写。在 Pi 里换成 `/skill:flow …`，在 codex 里换成 `$flow …`，后面的参数不变。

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
[ADR 0013](adr/0013-tracker-abstraction-and-local-mode.md) for the full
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
`wsl.exe`, so the install in WSL is all it needs; no Windows-side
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

## Worker 临时目录

每个 Worker 和 Design session 都拿到一个专用临时目录（默认在 `/tmp/flow-<uid>/`
下，按主检出路径区分仓库），只建不删；Flow 合并后随 worktree 一起由清理步骤整体
删除。Worker 卡在需要人处理的确认弹窗时，Coordinator 会显示中文提醒，指明终端和
弹窗内容；你处理后 Worker 会自动继续。

## 卸载

在仓库目录运行 `./uninstall.sh`。它只删除本仓库建的软链接，保留你的 Route table。

返回：[项目 README](../README.md)。
