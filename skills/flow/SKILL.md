---
name: flow
description: Start and manage an orca workflow from any agent session.
---

# flow

Only `/flow`, `/flow setup`, `/flow help`, `/flow routes`, `/flow tracker`, `/flow version`,
`/flow upgrade`, `/flow upgrade workflow`, `/flow upgrade plugin`, `/flow plugin install`,
`/flow <description>`, `/flow #<issue>`, `/flow fix`, `/flow issue new`, `/flow issue list`,
`/flow issue show`, `/flow issue comment`, `/flow issue close`, `/flow merge`, `/flow resume`,
`/flow stop`, `/flow stop watch`, `/flow switch <handle>`, and `/flow watch` are implemented.
Every other command below must answer: "not implemented yet".

## Commands

- `/flow tracker`: view or choose the repository's Tracker.
  - Run `node <this skill directory>/flowctl.mjs tracker --json` first.
  - Show the title and the four numbered items exactly; ask the user to reply
    with a number. Execute the command shown on that exact line, translated to
    `tracker set <github|files> [--global]`.
  - `/flow tracker <github|files> [--global]` is a direct form; run the
    corresponding `tracker set` command immediately. `/flow tracker local` is
    an alias and runs `tracker set files`.
  - If this menu appeared because `/flow <description>`, `/flow #<issue>`,
    `/flow fix`, or `/flow resume <ID>` was refused, rerun that original
    command once after setting the Tracker.

- `/flow setup`: configure Supported agents and provider recipes for a new user.
  - Run `flowctl setup detect --json` and `setup plan --accounts <ids> --json`; follow its steps. Never ask for API keys in chat.
- `/flow <description>`: start a feature Flow.
  - Run `node <this skill directory>/flowctl.mjs start feature "<description>"`.
  - Relay its output verbatim, then end this conversation turn. Do not wait
    for orchestration messages and do not check any mailbox.
- `/flow #<issue>`: adopt an existing issue as a Flow issue.
  - Run `node <this skill directory>/flowctl.mjs start adopt <issue-number>`.
  - If the output is "需要类型", ask `#<issue> 是功能还是修复？`; rerun with
    `--kind feature` or `--kind fix` from the answer.
  - Relay its output verbatim, then end this conversation turn. Do not wait
    for orchestration messages and do not check any mailbox.
- `/flow fix <symptom>`: start a fix Flow.
  - Run `node <this skill directory>/flowctl.mjs start fix "<symptom>"`.
  - Relay its output verbatim, then end this conversation turn. Do not wait
    for orchestration messages and do not check any mailbox.
- `/flow issue new --title <标题> [--body-file <path|->]`: create an issue.
  - Run `node <this skill directory>/flowctl.mjs issue new --title "<标题>"
    [--body-file <path|->]`; pass the body through the file or stdin.
  - Relay its output verbatim, then end this conversation turn.
- `/flow issue list [--state open|closed|all] [--label <L>]`: list issues.
  - Run `node <this skill directory>/flowctl.mjs issue list [--state <state>] [--label <L>]`.
  - Relay its output verbatim.
- `/flow issue show <N> [--json]`: show an issue body and its comments.
  - Run `node <this skill directory>/flowctl.mjs issue show <N> [--json]`.
  - Relay its output verbatim.
- `/flow issue comment <N> --body-file <path|->`: comment on an issue.
  - Run `node <this skill directory>/flowctl.mjs issue comment <N> --body-file <path|->`.
  - Relay its output verbatim, then end this conversation turn.
- `/flow issue close <N> [--reason completed|not-planned] [--comment <text>]`: close an issue.
  - Run `node <this skill directory>/flowctl.mjs issue close <N> [--reason <reason>] [--comment "<text>"]`.
  - Relay its output verbatim, then end this conversation turn.
- `/flow`: show the Next steps list.
  - Run `node <this skill directory>/flowctl.mjs status [--json]`; `--json` outputs the machine-readable status model.
  - Relay its output verbatim.
  - The list follows the 建议顺序: query failures first, then gates/human/design
    work, interrupted or broken PRs, merge, cleanup, and checks; the same tier
    is ordered by Flow ID. Lines without a command or link are not numbered.
    A Flow that this `/flow` call has just cleaned up reserves its old number
    so later numbers do not shift, but its completed line is unnumbered and
    has no command.
  - When a mergeable PR exists, unclaimed issues say `先 /flow merge … 再开`.
    Do not offer their `/flow #N` commands first: a new worktree should be
    based on 最新 main.
  - To hold an issue until its dependency closes, write `依赖: #N` (or
    `依赖：#N`) in the issue body or a comment. Multiple issue numbers are
    allowed; unresolved dependencies move the issue to `等待中`.
  - When the user replies with only a number from that list, execute the
    command shown on that exact numbered line; do not recalculate it from the
    number. A line that shows only a link gets only that link relayed. For
    `/flow switch <handle>`, run
    `node <this skill directory>/flowctl.mjs switch <handle>`. Do not ask for
    merge confirmation again.
- `/flow help`: show user-facing help.
  - Read `help.md` in this skill directory and relay its content verbatim.
- `/flow watch`: open or switch to the repository's one read-only Watch tab.
  - Run `node <this skill directory>/flowctl.mjs watch start`.
  - Relay its output verbatim. Watch redraws the numbered Next steps list with
    the same numbers as `/flow` every `watch_interval`; it never executes a
    step or calls a model.
- `/flow version`: show the orca-workflow and panel plugin version overview.
  - Run `node <this skill directory>/flowctl.mjs version [--json] [--refresh]`.
  - Relay its output verbatim; do not run any upgrade command.
- `/flow upgrade`: upgrade orca-workflow and then the panel plugin; report each
  result independently, and never let one side's failure block the other.
  - Run `node <this skill directory>/flowctl.mjs upgrade [--json]`; relay its
    output verbatim, including the both-latest line.
- `/flow upgrade workflow [vX.Y.Z]`: switch this orca-workflow checkout to a
  release tag (latest without a tag), then rerun install and doctor.
  - Run `node <this skill directory>/flowctl.mjs upgrade workflow [vX.Y.Z] [--force] [--json]`.
  - Relay its output verbatim, including doctor fail/warn items. When it refuses
    because Flows are running, ask the user whether to rerun with `--force`.
- `/flow upgrade plugin [vX.Y.Z]`: upgrade the panel plugin to the latest
  release tag, or to the given tag (a rollback).
  - Run `node <this skill directory>/flowctl.mjs upgrade plugin [vX.Y.Z] [--approve <fp>] [--json]`.
- `/flow plugin install [vX.Y.Z]`: install the panel plugin for the first time.
  - Run `node <this skill directory>/flowctl.mjs plugin install [vX.Y.Z] [--approve <fp>] [--json]`.
  - Both plugin commands: on approval_required relay the permission list and
    fingerprint, ask “确认授权？”, and rerun with `--approve <fp>` only after
    the user agrees — never add `--approve` yourself. On WSL relay the printed
    Windows PowerShell command instead.
- `/flow routes`: change Route settings.
  - Run `node <this skill directory>/flowctl.mjs routes menu --json` first.
  - Wherever a step below says Enter, also accept `-` and say so in the
    prompt: codex does not submit an empty input.
  - Step 1: number the five Stages plus `report_interval` and
    `watch_interval` and show current values. Accept multiple numbers (for
    example `1 3`); pressing Enter ends with no changes. For either interval,
    ask directly for a duration such as `30m` or `1h`.
  - Step 2: for each selected Stage, number the agent/model combinations. Mark
    the current value and each agent's default model. Enter keeps the current
    value.
  - Step 3: number the selected model's supported efforts. Mark the model
    default and current effort. Enter keeps the current effort.
  - Run `routes set <stage> <agent> <model> [effort]` immediately after each
    Stage is chosen, then show flowctl's output or rejection exactly.
  - When changing `coordinator`, tell the user it only affects the next Flow or
    the next resume; other Routes take effect on the next dispatch.
  - A natural-language request such as "review uses sonnet high" or "report
    every 15 minutes" becomes the same single `routes set` command.
- `/flow resume <ID>`: resume a Flow.
  - Run `node <this skill directory>/flowctl.mjs resume <ID>`.
  - When the Flow PR conflicts with the base branch, this resumes the Flow so
    the Coordinator dispatches a rebase Worker for that conflict.
  - Relay its output verbatim, then end this conversation turn. Do not wait
    for orchestration messages and do not check any mailbox.
- `/flow stop [ID]`: stop a Flow.
  - Run `node <this skill directory>/flowctl.mjs stop [ID]`.
  - Relay its output verbatim. If it lists multiple Flows, ask the user for a
    Flow ID, then run `stop <ID>` and relay that output.
- `/flow stop watch`: close the Watch tab.
  - Run `node <this skill directory>/flowctl.mjs stop watch`.
  - Relay its output verbatim, including the message when no Watch tab exists.
- `/flow merge <ID>`: preflight-check, squash-merge, and clean up a ready Flow.
  - Run `node <this skill directory>/flowctl.mjs merge <ID>`.
  - If the PR conflicts with the base branch, the error tells the user to run
    `/flow resume <ID>` instead.
  - Relay its output verbatim, then end this conversation turn. Do not ask for
    confirmation; entering the command is the confirmation.

Always call `flowctl.mjs` by its path relative to this skill directory. It is
never installed into `PATH`.
