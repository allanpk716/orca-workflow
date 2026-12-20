---
status: accepted
---

# Worker 产出标记：宽容识别、失败附证据、契约测试兜底

Coordinator 判断 Worker 是否交付，靠的是 Worker（LLM）写出的固定字样：提交信息里的 `review-fix round=N`、`#票号`，issue 正文或评论里的 `<!-- flow:diagnosis -->`、`<!-- flow:design-done -->`、`<!-- flow:review round=N findings=K tradeoff=yes|no -->`。

2026-12-20，Flow #52 出了事故：修复 Worker 提交了 `Review-fix round=1：… #52`，而解析用的是区分大小写的 `/review-fix round=(\d+)/`。工作明明做完了，却被判为"没有 review-fix round=1 的提交"，又重派了两次，第 3 次失败后开了失败 Gate。Gate 上只有一句内部字样，用户看不出到底是 Worker 没干活，还是别的原因。

根因有两条：一是 LLM 写的字样和解析之间是死板的精确匹配；二是派发说明和解析器各写一份，没有东西保证两边一致。

决定（提交 8ad4ca5、d0a24b0）：

1. **宽容识别 Worker 写的标记**：不区分大小写，容忍 `=`、`:` 两侧和标记内的多余空白，标记可以和别的文字在同一行，`tradeoff` 值的大小写也归一。宽容不能变成误认：`round=10` 不能算 `round=1`，`#52` 不能算 `#5`。flowctl 自己写、自己读的标记（gate、await-human、progress、change-request、design-session、base-branch）不在此列，保持精确匹配。
2. **失败说明附证据**：提交类失败附上 flow 分支最近 3 条提交的首行，没有新提交就明说；标记类失败写明期望的那一行原文。这段文字既会进失败 Gate，也会作为 `previous` 进入重试 Worker 的派发说明，所以要短、用中文、能直接看懂。
3. **派发说明给出可原样复制的提交首行**（ticket / implement / rebase / review-fix）。重试时，如果改动已经提交、只是首行不合要求，就用 `git commit --amend` 改首行，不要重做改动。
4. **契约测试** `test/worker-markers.test.mjs`：每个模板要求 Worker 写的字样，渲染后必须能被对应解析器识别；同时覆盖宽容变体和不能误认的用例。

## 对后续改动的约束

- 改 `flowctl.mjs`、解析标记的函数（`flowFromIssue`、`designState`、`parseReviewMarkers`、`parseWorkerCommits`、`commitEvidence`）或 `skills/flow/stages/*.md` 的交付说明时，以上 4 条都要保留。合并或 rebase 遇到冲突时，不能退回到精确匹配、不带证据的失败句，或者"提交信息要包含 X"这种写法。
- 新增让 Worker 写的标记时，必须同时满足三条：解析宽容；失败说明写明期望字样；在 `test/worker-markers.test.mjs` 里加上模板与解析器之间的契约用例。
- `test/worker-markers.test.mjs` 失败时，不能靠删除或放宽断言来过测试。

## Considered Options

- **只把那一个正则改成不区分大小写**：否决。同类风险在诊断、审查、design-done 标记和票号引用上同样存在，下一次换个地方照样会出事。
- **让 Worker 回报结构化结果（worker_done 带 JSON），不再看提交和评论**：暂不做。改动面大，要动 Orca 协议约定；而且提交和评论本来就是要留在 GitHub/git 里的进度事实（ADR 0002），按现状宽容识别就够了。
