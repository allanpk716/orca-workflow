---
status: accepted
---

# 本机运行时状态不属于 Flow 进度

ADR 0002 和 0013 规定，Flow 进度只存在 Tracker 和 git 里；Coordinator 和 Worker 不持有必须保留的状态。同一台机器上同时跑多个 Flow 时，Worker 叠加起来会让 GLM 返回 429，所以要加一个整台机器共用的 Worker 上限，满了就全局排队。这需要回答"现在本机有几个 Worker 在跑"，还需要一个互斥锁，防止两个 Coordinator 同时抢到最后一个名额。决定（2026-12-21，Flow #103）：

- 名额、排队和派发锁都属于**本机运行时状态**，不是 Flow 进度。它们只说明"此刻这台机器上在跑什么"，丢了不会损失任何 Flow 信息，下一次检查就能从 Orca 重新得出。
- 有多少名额被占用，只看本机 Orca 的实时状态：`worker-list` 里 `terminalState=active` 的 supervised Worker。flowctl 不另外记账，因此 Worker 崩溃、终端被关、机器重启之后，名额都会自然回收。
- 只有两样东西落盘，都放在用户级状态目录 `$XDG_STATE_HOME/orca-workflow/`（没有这个变量时用 `~/.local/state/orca-workflow/`），而且都带 TTL，过期即视为陈旧，可以直接忽略或清掉：一是派发前的短时互斥锁，用原子 `mkdir` 实现；二是排队在场标记，等待中的 Flow 每次轮询都刷新它，`/flow` 和 Watch 靠它显示哪个 Flow 在排队。
- 上限检查不读也不写 Tracker，不用 issue、评论、标签或 PR，所以 GitHub tracker 和 Local tracker 下行为完全一样，没有 gh 也能工作。
- 名额只按主机计。macOS 主机和 WSL 主机（ADR 0006）各算各的，不共享。

## Considered Options

- **把名额记在 Tracker 里（标签或评论）**：否决。会额外消耗 GitHub API 额度，本地模式下也没有跨仓库的公共位置；进程崩溃后还会留下脏记录，需要人工清理。
- **flowctl 自己维护一份长期计数文件**：否决。Worker 崩溃或终端被关时没人去减计数，名额会被永久占住；Orca 已经知道哪些 Worker 还活着，没必要再维护一份可能和它不一致的副本。
- **放进 git 公共目录（Local tracker 的位置）**：否决。那里按仓库隔离，而上限是跨仓库的。
- **在 Orca 上游实现**：可以彻底管住绕开 flowctl 开的会话，但不在本仓库控制范围内。留作后续。

## Consequences

- 绕开 flowctl、直接调用 `orca agent launch` 或手动派出的会话：如果是 supervised Worker，会占用名额，但 flowctl 不会拦住它们。
- 上限只能削减并发峰值。429 如果是按请求速率或 token 速率触发的，限制并发并不能完全避免。
- v1 不保证先来先派，多个 Flow 同时等待时，理论上有可能一直抢不到名额。
