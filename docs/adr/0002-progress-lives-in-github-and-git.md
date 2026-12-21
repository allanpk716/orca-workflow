---
status: accepted
---

# Flow 进度只存在 GitHub 和 git 里，用显式标签记录，任何 Coordinator 都能直接读出

前身把进度散落在认领记录、运行目录、keeper 状态等本地文件里，任何一份坏了或跟实际对不上就恢复不了。决定（2026-12-16）：Flow 启动时先建 Flow issue，它的编号就是 Flow ID；规格写在 Flow issue 正文里，Ticket 是它的子 issue；Ticket 只有在合入 `flow-<ID>` 分支后才关闭；讨论记录、诊断报告、每轮审查的 findings 都写成 Flow issue 的评论；Flow 状态用标签 `flow:active` / `flow:ready` / `flow:done` / `flow:stopped` 表示；当前 Stage 用显式标签 `stage:design` / `stage:implement` / `stage:review` / `stage:pr` 表示，每进入一个 Stage 就改一次。Coordinator 和 Worker 不持有任何必须保留的状态，Orca 的 run / task 只当作「现在在跑什么」的视图。`/flow resume <ID>` 起一个新 Coordinator，读出阶段标签和还开着的 Ticket，从那一步接着做。不从 git 历史和 issue 关系里推算进度：前身的 `pipeline-status.sh`（2349 行）就是这样推算长出来的。

## Considered Options

- **本地状态文件或计数器（如 F-001）**：否决。跨分支、跨机器会冲突，坏了没法核对。
- **以 Orca run 为真相**：否决。Orca 重启或 run 丢失后就无从恢复，而且它对 GitHub 上的规格和票一无所知。
- **讨论记录写成仓库里的文件**：否决。讨论期间往哪个分支 commit 本身就是个问题；写成 issue 评论不碰分支，又耐久，手机上也能看。

## Consequences

- 每个 Flow 依赖 GitHub 可用；没有网络时无法启动或恢复。
- to-spec 调用时要额外说明「写进 Flow issue 的正文，不要新开 issue」，这是对上游技能的唯一一处偏离。
- 补充（2026-12-17，#1/#9）：标签清单另含修复 Flow 的 `stage:diagnose`，以及 Ticket 被放下时打的 `flow:skipped`（票保持打开）。Worker 的重试计数与失败 Gate 的决定只存在当前 Run 的任务标题里（`attempt=N`），resume 建新 Run 后从 1 重新计数，属于「现在在跑什么」的视图，不是必须保留的状态。
- 补充（2026-12-18，#13）：中途改需求时 Coordinator 写一条首行为 `<!-- flow:change-request -->` 的评论（用户原话），并把阶段标签改回 `stage:design`；设计是否完成按评论先后判断——最后一条 `flow:design-done` 晚于最后一条 `flow:change-request` 才算完成。作废的票以 not planned 关闭，已关闭的票不动。
- 修订（2026-12-21，#89）：被 ADR 0013 修订，"GitHub"换成 Tracker（GitHub tracker 或 Local tracker），其余结论不变。
