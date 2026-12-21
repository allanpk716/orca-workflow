# orca-workflow

orca-workflow is a thin workflow layer over Orca orchestration and the
mattpocock skills. It starts a Flow, routes each Stage to the chosen agent and
model, keeps progress in GitHub and git, and stops for human decisions at
Gates. The vocabulary is in `GLOSSARY.md`; the design decisions are in
`docs/adr/`.

## Install

Written so an agent can run it top to bottom. macOS and Windows + WSL2
(Ubuntu 24.04); native PowerShell/cmd is unsupported. Stop at the first failing
check and apply its fix before going on. On Windows, go directly to
“Windows (WSL2)” below; that section has the complete Claude-free setup.

### 1. Prerequisites

| Check | Fix |
|---|---|
| `node --version` prints v22 or later | install Node.js 22 or later |
| `orca agent installed --json` succeeds | install the Orca app and start it |
| `gh auth status` succeeds | `gh auth login`, then `gh auth setup-git` |
| mattpocock-skills source: if `~/.claude/plugins/installed_plugins.json` exists it must list `mattpocock-skills@mattpocock`; otherwise `~/.agents/mattpocock-skills` must be a checkout | registry file exists without the entry: in Claude Code `/plugin marketplace add mattpocock/skills`, then `/plugin install mattpocock-skills@mattpocock`; registry file absent: clone `https://github.com/mattpocock/skills` to `~/.agents/mattpocock-skills` and checkout the sha in `UPSTREAM` |
| default Routes only: `orca agent models --agent codex --json` lists `glm-5.3` | install the codex CLI and configure that model, or change the codex Routes after install (step 3) |

Nothing here uses `codex exec` or any wrapper script: every Stage runs as an
Orca agent in an Orca terminal tab. The `UPSTREAM` file pins the tested
mattpocock-skills version; a different version only prints a warning.

### 2. Install

From the repository root:

```sh
./install.sh
git config core.hooksPath .githooks
```

`install.sh` is idempotent and creates user-level skill symlinks plus the
default Route table:

- `~/.claude/skills/flow` and `~/.agents/skills/flow` → `skills/flow`
- `~/.agents/skills/<name>` → the selected mattpocock source's skills
- `~/.config/orca-workflow/routes` (or `$XDG_CONFIG_HOME/orca-workflow/routes`;
  `FLOW_ROUTES_FILE` overrides it), written only if absent

It refuses to overwrite a real file or directory at a symlink target; move it
away and rerun.

### 3. Verify

On a fresh machine (especially Windows), start with the read-only environment
doctor: it probes Node, git identity, `gh` auth, the Orca CLI, the skill
installs (symlink or copy), the Route table, codex model-catalog coverage, and
the UPSTREAM pin, and prints a per-item fix for everything missing. It changes
nothing. Each check reports `ok`, `warn`, or `skip` (safe to continue, exit 0)
or `fail` (must be fixed first, exit 1):

```sh
node skills/flow/doctor.mjs          # add --json for machine-readable output
```

```sh
node skills/flow/flowctl.mjs version
node skills/flow/flowctl.mjs routes show
node --test 'test/*.test.mjs'
```

Then, inside the target repository (any GitHub repo you want Flows in), run
`node <orca-workflow>/skills/flow/flowctl.mjs preflight`. It rechecks Orca,
`gh`, the symlinks and the Route table, registers the repo with Orca, and
creates the Flow labels. Every failure prints its own fix. A new agent session
is needed before `/flow` shows up as a skill.

To run without codex, set each codex Stage to claude, for example
`node skills/flow/flowctl.mjs routes set implement claude opus high` (same for `coordinator`), or
use `/flow routes`.
Change the Watch redraw interval with
`node skills/flow/flowctl.mjs routes set watch_interval 1m`.

### Windows (WSL2)

Use Orca for Windows with an Ubuntu 24.04 WSL2 distribution as the host. Add
the WSL2 host in Orca for Windows, then run every command below in that host's
WSL terminal. The repository, toolchain, and agents all stay inside WSL;
Claude Code is not required.

Last verified: 2026-12-20, Ubuntu 24.04, Orca for Windows 1.4.316, codex 0.164.0, orca-workflow 67592f6 (Flow #77 branch, merged into main as Flow #77).

When this README shows a `/flow …` command, use `$flow …` in codex instead.
For example, check the version with `$flow version`, or merge a completed Flow
with `$flow merge <ID>`. codex 0.164.0 does not recognize the `/flow …` form.

On a Windows machine without an Ubuntu distribution, install one from
PowerShell with `wsl --install -d Ubuntu-24.04`. On first launch, create the
default Linux user when Ubuntu asks for it. If another WSL distribution is
already the default, run `wsl --set-default Ubuntu-24.04`, then add this
distribution as the host in Orca for Windows. Machines that already have WSL2
enabled, for example through Docker Desktop, usually do not need a restart.

| Check | Fix |
|---|---|
| Orca for Windows lists the WSL2 host | add the WSL2 host in Orca for Windows |
| in WSL: `node --version` prints v22 or later | install Node 22+ LTS in WSL with NodeSource or nvm; do not use Ubuntu's apt `nodejs` (18.x) |
| in WSL: `gh auth status` succeeds | run `gh auth login` in WSL, then `gh auth setup-git` so Git HTTPS pushes use gh credentials |
| in WSL: `orca --version` prints a version | add `~/.orca/cli/bin` to `PATH`; Orca for Windows installs the CLI there but does not put it on the default `PATH` |
| in WSL: `git config user.name` and `git config user.email` print values | run `git config --global user.name <name>` and `git config --global user.email <email>` so worktree commits succeed |
| in WSL: `codex --version` prints a version | install the codex CLI in WSL |
| in WSL: `codex` starts without an update prompt | set `check_for_update_on_startup = false` in `~/.codex/config.toml`; like `model_provider` and `model_catalog_json`, it is a top-level key and must be placed before the first `[table]` in that file—appending it at the end puts it in the last table, where it does not take effect; an update prompt blocks unattended agent sessions |
| `orca agent models --agent codex --json` lists `glm-5.3` and `glm-5.3-flash` | configure the codex GLM models in WSL as described below |

For the codex GLM models, use a provider ID of your choice and configure:

- Top-level keys in `~/.codex/config.toml`, before the first `[table]`:
  `model_provider = "<id>"` and `model_catalog_json = "~/.codex/models.json"`.
- In the `[model_providers.<id>]` table, set `base_url` to the Zhipu official
  Responses endpoint, `wire_api = "responses"`, and
  `env_key = "ZAI_API_KEY"` (the placeholder variable name).
- In `~/.codex/models.json`, list both `glm-5.3` and `glm-5.3-flash`.
- Provide the API key only through the environment variable named by
  `env_key`, such as `ZAI_API_KEY`; do not put a real key in these files.

Keep the repository in the WSL home directory; do not clone or move it under
`/mnt/c`:

```sh
cd ~
git clone https://github.com/allanpk716/orca-workflow.git
cd ~/orca-workflow
```

Clone the mattpocock skills checkout used when Claude Code is absent, and pin
it to the sha in `UPSTREAM`:

```sh
mkdir -p ~/.agents
git clone https://github.com/mattpocock/skills ~/.agents/mattpocock-skills
git -C ~/.agents/mattpocock-skills checkout 5beb35b040e3de97e54fa9e386d7e42d15c295c2
```

Install and verify from the repository root:

```sh
./install.sh
git config core.hooksPath .githooks
node skills/flow/flowctl.mjs version
node skills/flow/flowctl.mjs routes show
node --test 'test/*.test.mjs'
```

For an all-codex Route table, run:

```sh
node skills/flow/flowctl.mjs routes set coordinator codex glm-5.3-flash low
node skills/flow/flowctl.mjs routes set design codex glm-5.3 high
node skills/flow/flowctl.mjs routes set review codex glm-5.3 high
node skills/flow/flowctl.mjs routes set diagnose codex glm-5.3 high
node skills/flow/flowctl.mjs routes set implement codex glm-5.3 high
```

Finally, from a target repository, run:

```sh
node ~/orca-workflow/skills/flow/flowctl.mjs preflight
```

### Uninstall

`./uninstall.sh`. `install.sh` and `uninstall.sh` are thin wrappers around
`flowctl install` / `flowctl uninstall`. Uninstall keeps the Route table and
removes only symlinks owned by this repository; there is no legacy cleanup
mode. New clones must run the `git config` command above so the pre-commit
hook runs the L0 tests and budget check.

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
tagged:

```sh
orca plugin install allanpk716/flow-orca-plugin   # first install asks for --approve <fingerprint>
```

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

The L2/L3 toy repository is `/Volumes/Datas/orca/orca-workflow-toy`
(`allanpk716/orca-workflow-toy`, private). Verification layers:
`node --test 'test/*.test.mjs'` (L0), `npm run contract`, `npm run try -- <stage>` (L2),
`npm run smoke` (L3), and `node skills/flow/flowctl.mjs verify [base]`
(selects a layer from the diff; L2/L3 run in background Orca tabs).

Run `node --test 'test/*.test.mjs'` for L0 tests and
`node test/budget.mjs` for the budget check. Hard limits:

- Code (`skills/flow/flowctl.mjs`, `install.sh`, `uninstall.sh`): at most 5000
  lines total, with every line at most 120 Unicode characters. Keep one
  statement per line, except short guards such as `if (...) return x;`.
- Each `SKILL.md`: at most 150 lines.
- All markdown under `skills/`: at most 600 lines total.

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
- 原生 Windows（PowerShell/cmd）；Claude harness 跑 GLM 的组合（claude-glm、claude-flash）。
- 按仓库覆盖 Route；Route 到期、迁移、已验证目录。
- 部署、上线、发版；成本统计（只列 Route 和耗时）；复盘（需要时手动用 retro）；wayfinder 地图与批量规划；看板。
- 本项目自己的 release 流程。
- MAINTAINING.md 一类经验文件；文档只有 README、GLOSSARY、ADR、各技能 SKILL.md（ADR 0004）。
