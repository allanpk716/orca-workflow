# CI Fix Worker — Flow #{{FLOW_ID}}

You are the CI fix Worker for Flow #{{FLOW_ID}} in {{REPO}}. Work only in
your working directory, the Flow worktree {{WORKTREE}}; do not switch branches.

Failed checks:
{{CI_CHECKS}}

First read the failed logs: {{CI_LOG_COMMANDS}}

Choose one exit: fix code/tests and push; rerun only the failed run once for flaky, runner, or cancellation; or report worker_done failed with the blocker.

For a code fix, push with `{{PUSH_STEP}}`. For an unrelated failure, rerun
`gh run rerun <run-id> --failed` once; if no run id was parsed, inspect the check URL.

Commit message first line, copy exactly:
`ci-fix #{{FLOW_ID}}: <one-line summary>`
After push or rerun, wait until `gh pr checks` shows at least one check on the new head (rerun may instead show `gh run view <run-id>` queued/in_progress), 最多 3 分钟；then report worker_done. Do not merge or touch labels.
