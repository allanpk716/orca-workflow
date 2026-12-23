---
status: accepted
---

# GitHub 读取层：先做变化检测，再用按 issue 记录的状态缓存，Coordinator 也读

ADR 0016 只做了止血：缓存 Tracker 读调用的录制结果，TTL 内回放，任何写操作后整仓作废，Coordinator 不读缓存。实测仍不够：进度评论每个汇报间隔都会改一次，活跃仓库几乎每轮都整仓重查；gh 子命令既不支持免额度的条件请求，也不暴露账号剩余额度。决定（2026-12-22，Flow #112，GitHub 仍是唯一权威，本机只做缓存）：

- tracker-github 内部新增 GitHub 专用读取层：读路径直接调 GitHub REST/GraphQL API，token 每个进程从 `gh auth token` 取一次，只放内存；写路径继续走 gh。读取层出错不退回 gh。
- **状态缓存改为按 issue/PR 记录的仓库快照**，由 tracker-github 维护；flowctl 的录制回放包装和写后整仓作废取消。Tracker 对外接口不变，Local tracker 不受影响。
- **所有读取方先做变化检测再用缓存**，包括 Coordinator：每条命令第一次读之前用 REST 条件请求（ETag，304 不计主限流）问仓库有没有变；没变直接用缓存，变了只重读 `updated_at` 变了的、被本机写过的、还没缓存过的 issue/PR，合成一条 GraphQL。因此缓存没有 TTL 滞后，ADR 0016 不让 Coordinator 读缓存的理由不复存在。
- **写后只标脏，不在本地拼装写入结果**：gh 写命令不返回新的 `updated_at`，变化检测无法分辨自己的写，照样要重读；缓存因此只装从 GitHub 读回的内容。
- 变化检测看不到的 PR CI 与可合并状态，单独对每个开着的 Flow PR 做条件请求；`/flow merge` 的合并前检查始终实时读。
- 变化检测或重读失败时照常报错，不拿缓存当真相推进状态机；缓存只在限流冷却中供 Watch、`/flow`、面板展示，并标注数据年龄。

## Considered Options

- **沿用 ADR 0016 的录制回放、加 ETag**：否决。录制结果无法按 issue 局部更新，任何变化仍要整仓重查。
- **写成功后把结果直接写进缓存（write-through）**：否决。省不下重读，还会让缓存里出现 GitHub 上并不存在的拼装数据。
- **Coordinator 继续实时读、只给 Watch 用缓存**：否决。变化检测免额度且无滞后，Coordinator 读缓存没有代价，而它的 `next`/`exec` 正是重复读取的大头。
- **git 状态分支、webhook 中继、本地权威加 GitHub 镜像**：否决。用户确认不需要跨机器查看 Flow；这些方案要么新增 tracker 种类，要么造成数据分裂。
- **GitHub App 安装 token 拿独立额度**：暂不做。要建 App、分发私钥、签 JWT，等本方案落地后看实测消耗再定。

## Consequences

- 取代 ADR 0016 的两条："只有 statusModel 的调用方读缓存"和"写操作后作废整仓缓存"。0016 关于限流冷却的结论不变。
- v1 只支持 github.com；GHES 以后再做。
- 绕开 flowctl 直接用 gh 改 GitHub 的工具，其改动仍会被变化检测发现，只是要等到下次读取。
- 测试不再能只靠 gh 命令 mock 覆盖读路径，需要一个模拟 GitHub HTTP 的测试替身。
