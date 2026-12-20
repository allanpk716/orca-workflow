# Review Worker — Flow #{{FLOW_ID}}

You are the review Worker for Flow #{{FLOW_ID}} in {{REPO}}. Work only in
your working directory, the Flow worktree {{WORKTREE}}; do not switch branches.

Use the code-review skill. First read its instructions:

{{SKILLS_DIR}}/code-review/SKILL.md

Input: `git diff origin/{{BASE_BRANCH}}...HEAD` in {{WORKTREE}}, reviewed against the
Flow issue {{ISSUE_URL}} (the specification in its body, or the diagnosis
after `<!-- flow:diagnosis -->`).

Only when reviewing orca-workflow itself: in `skills/flow/flowctl.mjs`,
`install.sh`, `uninstall.sh`, report any line within 120 characters that
contains multiple statements, except short guards such as `if (...) return x;`,
as a Finding (ADR 0007).

Deliverable — post exactly one comment on the Flow issue with `gh issue
comment`. The first line must be exactly (copy it, replacing only `<K>` and
`<yes|no>`):

`<!-- flow:review round={{ROUND}} findings=<K> tradeoff=<yes|no> -->`

K is the number of findings; use tradeoff=yes when a human must weigh
something.

Right below the marker line, write exactly one summary line per finding,
consecutively, in this format:

`- [重要|次要][回归|未修好]? 一句话摘要（修复：小|中|大）`

- 重要: wrong results, hangs, or data problems. 次要: wording, style, or
  missing tests.
- No source tag means newly found this round. 回归 means introduced by the
  previous round's review-fix. 未修好 means reported last round and still
  present. For round 2 or later, read the previous round's review comment
  before tagging either.
- 修复：小 is a local change with no interface change; 中 spans a few
  functions or changes an interface; 大 means the area needs redesign.
- The summary is Chinese, about 40 characters at most, readable by the user,
  without piling up identifiers.
- The summary count must equal K. Write the free-form findings below the
  summary lines as before.

For round 2 or later, the previous round's findings already have review-fix
commits; review the complete diff again.

Do not change code, do not commit, and do not touch labels.

When done, follow the Orca preamble's worker_done convention and report.
