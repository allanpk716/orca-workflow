# orca-workflow

orca-workflow is a thin workflow layer over Orca orchestration and the
mattpocock skills. It starts a Flow, routes each Stage to the chosen agent and
model, keeps progress in GitHub and git, and stops for human decisions at
Gates. The vocabulary is in `GLOSSARY.md`; the design decisions are in
`docs/adr/`.

## Install

Written so an agent can run it top to bottom. macOS only. Stop at the first
failing check and apply its fix before going on.

### 1. Prerequisites

| Check | Fix |
|---|---|
| `node --version` prints a version | install Node.js |
| `orca agent installed --json` succeeds | install the Orca app and start it |
| `gh auth status` succeeds | `gh auth login` |
| `~/.claude/plugins/installed_plugins.json` lists `mattpocock-skills@mattpocock` | in Claude Code: `/plugin marketplace add mattpocock/skills`, then `/plugin install mattpocock-skills@mattpocock` |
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
- `~/.agents/skills/<name>` → the mattpocock plugin's skills
- `~/.config/orca-workflow/routes` (or `$XDG_CONFIG_HOME/orca-workflow/routes`;
  `FLOW_ROUTES_FILE` overrides it), written only if absent

It refuses to overwrite a real file or directory at a symlink target; move it
away and rerun.

### 3. Verify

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

### Uninstall

`./uninstall.sh`. `install.sh` and `uninstall.sh` are thin wrappers around
`flowctl install` / `flowctl uninstall`. Uninstall keeps the Route table and
removes only symlinks owned by this repository; there is no legacy cleanup
mode. New clones must run the `git config` command above so the pre-commit
hook runs the L0 tests and budget check.

## Flow commands

- `/flow <description>`: start a feature Flow.
- `/flow #<issue>`: adopt an existing issue as a Flow (asks feature or fix if
  its labels do not say).
- `/flow fix <symptom>`: start a fix Flow.
- `/flow`: list Flows.
- `/flow version`: show the installed version.
- `/flow routes`: show the numbered Route menu.
- `/flow resume <ID>`: resume a Flow.
- `/flow stop <ID>`: stop a Flow.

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

- Code (`skills/flow/flowctl.mjs`, `install.sh`, `uninstall.sh`): at most 2000
  lines total.
- Each `SKILL.md`: at most 150 lines.
- All markdown under `skills/`: at most 600 lines total.

When something goes wrong or a feature seems necessary, follow ADR 0004: first
delete something, second hand the rare case to a human Gate, and only last add
code or playbook text. Raising a limit requires an ADR first. Documentation is
limited to README, GLOSSARY, ADRs, and each skill's `SKILL.md`.

## Not doing

- 按依赖并行实现、每票子 worktree、票分支合回与冲突 Worker（M2，ADR 0004）。
- `/flow merge` 合并队列、合并前同步 main、squash 合并。
- 自动合并到 main、无人值守落地、自动拍板。
- Windows；Claude harness 跑 GLM 的组合（claude-glm、claude-flash）。
- 按仓库覆盖 Route；Route 到期、迁移、已验证目录。
- 部署、上线、发版；成本统计（只列 Route 和耗时）；复盘（需要时手动用 retro）；wayfinder 地图与批量规划；看板。
- 本项目自己的 release 流程。
- MAINTAINING.md 一类经验文件；文档只有 README、GLOSSARY、ADR、各技能 SKILL.md（ADR 0004）。
