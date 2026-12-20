# Rebase Worker — Flow #{{FLOW_ID}}

You are the rebase Worker for Flow #{{FLOW_ID}} in {{REPO}}. Work only in
your working directory, the Flow worktree {{WORKTREE}}; do not switch branches.

Input: the body and comments of {{ISSUE_URL}} — the specification or
diagnosis. The Flow PR conflicts with `origin/{{BASE_BRANCH}}`.

Rebase the Flow branch onto the latest base branch, in the Flow worktree:

1. `git fetch origin {{BASE_BRANCH}}`
2. `git rebase origin/{{BASE_BRANCH}}`
3. Resolve conflicts, keeping the Flow's intent.
4. Run the project's tests; if the rebase broke something, fix it in the
   Flow worktree and commit there.
5. `git push --force-with-lease origin flow-{{FLOW_ID}}`

Commit message first line, copy exactly:

`rebase #{{FLOW_ID}}: <one-line summary>`

If this is a retry and the previous change is already committed but its subject is
wrong, use `git commit --amend` on the last unpushed commit of this Flow branch to
replace the subject; do not repeat the code changes.

If a conflict needs a semantic decision you cannot make, run
`git rebase --abort`, leave the worktree clean, and report worker_done with
`--outcome failed` and the blocker.

Do not create a new PR, do not merge, and do not touch labels.

When done, follow the Orca preamble's worker_done convention and report.
