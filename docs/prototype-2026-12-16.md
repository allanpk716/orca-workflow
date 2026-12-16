# 原型验证：Orca 原生编排能否支撑 Coordinator 设计（2026-12-16）

Orca 1.4.310，gh 2.103.0。由 codex worker（glm-5.3）在本地玩具仓库实测，主会话抽查了 V2、V4、V6 和清理结果。原始报告：`~/.cache/codex-runs/orca-workflow-20261216-1152-prototype/result.md`。

## 结论

| 题 | 结论 | 对设计的影响 |
|---|---|---|
| V1 唤醒 | 成立 | Coordinator 空闲时，Orca 会把 `worker_done` 注入它的标签页，并自动开始新一轮。Coordinator 阻塞在 `check --wait` 时，用户在标签页的输入会中断这次等待（exit 130，不算失败）并被立即处理，之后的事件不会丢失。所以 ADR 0003 和 Q39 的「`check --wait` + 30 分钟超时当心跳」可行。还有一点没验证：codex 的单次 shell 命令能否阻塞 30 分钟不被它自己的超时打断。实现时先确认；不行就缩短等待时间，在 `flowctl` 里按时间判断是否需要汇报。 |
| V2 技能可见性 | 部分成立 | 用户级 `~/.agents/skills/<name>` 软链能被 codex 识别为可用技能；仓库内 `.agents/skills/` 只能当文件读到，不会进入技能清单。所以 `install.sh` 只软链到用户级。 |
| V3 依赖自动开工 | 不成立 | `--deps` 只是把下游任务从 `pending` 改成 `ready`，并不会自动派发。何时派发下一张票由 `flowctl next` 决定（这一条影响的是 M2 的并行，M1 是串行）。`--worktree new-child` 的分支名可以用 `--name` 指定，基线用 `--base-branch` 指定；父 worktree 由调用方所在的终端推断，所以 Coordinator 必须在 Flow worktree 里的终端中派发。 |
| V4 持久化 | 成立（没有实测重启） | run、task、worker、gate、消息都存在磁盘上的 SQLite（`~/Library/Application Support/orca/orchestration.db`，WAL 模式）。Orca 重启后视图大概率还在；即使丢了，按 ADR 0002 也不影响恢复。 |
| V5 交互式 Design session | 成立 | `orca agent launch --agent claude --model … --surface terminal --worktree … --prompt …` 能在指定 worktree 里开一个交互会话；通过 `agent read` 或 `terminal read` 能读到它的输出。Design session 不是 orchestration worker，没法发 `worker_done`，所以完成时要由它自己执行 `orca orchestration send --to run:<id>` 通知 Coordinator。这条要写进讨论阶段的派发说明。 |
| V6 子 issue | 成立 | `gh issue create --parent <N>` 原生支持子 issue，还带 `--blocked-by` 和 `--blocking`，所以 Ticket 的阻塞关系也能直接写进 GitHub。 |

## 新发现的约束（实现时必须处理）

1. **`ORCA_TERMINAL_HANDLE` 会被继承。** 从某个 agent 会话的 shell 里调用 orca，调用方身份默认就是那个会话的终端，Flow 的事件会被投到触发 `/flow` 的会话里（本次实验就把升级通知和 worker_done 投到了主会话）。`flowctl start` 拉起 Coordinator 时要清掉这个变量；Coordinator 进入自己的终端后，用 `run-create` 绑定自己的 run，之后所有派发都从它自己的终端发出。
2. **Orca 模型目录里列出的强度不一定真能用。** 目录显示 claude/haiku 支持 low，`agent launch --model haiku --effort low` 却被拒绝。所以写入路由时的校验（Q22）只能拦住明显错误，派发失败仍要原样转告用户。
3. **`gate-create` 不接受 `--run`**，它只认调用方已经绑定的 run，所以只能在 Coordinator 自己的终端里创建 Gate。
4. **旁观者不能用会消费消息的 `check`**，否则会把 Coordinator 的消息偷走。`/flow` 查看状态时只能用 `--peek`，或者只读 GitHub。
5. **回执的字段名是 `result.runId` 和 `result.taskId`**，不是 `result.id`。这要写进 `flowctl` 适配层的契约测试。
6. **Orca 没有 `repo rm`**，取消注册仓库要用 `orca project setup-delete`。这一点 v1 用不到，记在这里。
