---
status: accepted
---

# GitHub 读取走本机状态缓存，限流时整机冷却

同一个 GitHub 账号的 GraphQL 主限流是每小时 5000 点，所有机器、所有 Flow、Watch、面板和 `/flow` 共用。实测压力几乎全部来自状态轮询：Watch 和面板各自每 30 秒完整查一轮，彼此不共享结果；gh 本身不做限流退避，撞上限流后各方仍按原节奏重试，消耗更快。决定（2026-12-22，Flow #111）：

- **只缓存 Tracker 读取结果，不缓存整个状态模型**。刷新者用真实 Tracker 跑 `statusModel`，把每个读调用（方法 + 参数 → 结果）录进**状态缓存**；TTL 内其他读取方用回放代替真实 Tracker。Orca 状态（Coordinator 在线、待答 Gate、排队）、git、worktree 和已合并 Flow 的清理仍然实时执行。
- 只有 `statusModel` 的调用方（Watch、`/flow`、面板）读缓存。Coordinator 推进 Flow 的命令仍然实时读，否则用户在 GitHub 上的回复会被延迟。flowctl 对本仓库做过任意 Tracker 写操作后，作废该仓库的缓存。
- **限流冷却是整台机器的状态**，在 GitHub 适配器里统一守卫：冷却中读和写都不发请求，直接报一个可识别的错误，并带上恢复时间，只放行 `gh api rate_limit`。写操作不静默丢弃，也不阻塞等待，由调用方（Coordinator 经 `flowctl wait`）等到恢复时间再重试。
- 缓存和冷却标记都属于 ADR 0015 所说的本机运行时状态：放在用户级状态目录，带 TTL，丢了不损失 Flow 信息，不同主机之间不共享。只在 GitHub tracker 下生效，Local tracker 的代码路径不变。

## Considered Options

- **缓存整个 `statusModel` 输出**：否决。Gate 和 Coordinator 在线状态会跟着滞后一个 TTL；Watch 刷新时不做清理，`/flow` 一直命中 Watch 写的缓存，已合并 Flow 就永远不会被清理。
- **冷却中写操作照常发请求**：否决。主限流耗尽时 GraphQL 写操作必然失败，继续请求只会延长限流，次级限流下还可能被 GitHub 进一步处罚。
- **冷却中写操作阻塞到恢复**：否决。可能要等几十分钟，超出 agent 单次工具调用的时限。
- **改为直连 GitHub API、查询瘦身、ETag 条件请求**：能从根本上降低消耗，但改动面大，留给后续的专用 GitHub 读取层。本 ADR 只做止血。

## Consequences

- Watch、`/flow` 和面板显示的 GitHub 数据最多滞后一个 TTL（默认等于 `watch_interval`），界面上标注数据年龄。
- 不同主机之间互不知道对方已经进入冷却，各自撞上一次限流报错后才进入冷却。
- 绕开 flowctl 直接调用 `gh` 的工具既不受冷却约束，也不会触发冷却。
- 修订（2026-12-22，#112/#129）：被 ADR 0017 修订，"只有 statusModel 的调用方读缓存"、"写后作废整仓缓存"和"TTL 内回放、常态标注数据年龄"三条取消，改为所有读取方先做变化检测再用按 issue 记录的状态缓存；平时不显示数据年龄，只有限流冷却中展示快照时标注；限流冷却的结论不变。
