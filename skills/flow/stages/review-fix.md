# Review-fix Worker — Flow #{{FLOW_ID}}

You are the implement Worker for Flow #{{FLOW_ID}} in {{REPO}}. Work only in
your working directory, the Flow worktree {{WORKTREE}}; do not switch branches.

Use the implement skill and work in the tdd skill's style. First read their
instructions:

{{SKILLS_DIR}}/implement/SKILL.md

{{SKILLS_DIR}}/tdd/SKILL.md

Input: the body and comments of {{ISSUE_URL}}. Fix only the findings under the
`<!-- flow:review round={{FINDINGS_ROUND}} ... -->` comment, and add tests.

If you need information you cannot obtain yourself, ask the Coordinator with
orchestration `ask`, then end your turn and wait for the answer. Do not guess.

Deliverable — commit in {{WORKTREE}}.

Commit message first line, copy exactly:

`review-fix round={{FINDINGS_ROUND}} #{{FLOW_ID}}: <one-line summary>`

If this is a retry and the previous change is already committed but its subject is
wrong, use `git commit --amend` on the last unpushed commit of this Flow branch to
replace the subject; do not repeat the code changes.

Do not push, do not touch labels, and do not open a PR.

When done, follow the Orca preamble's worker_done convention and report.
