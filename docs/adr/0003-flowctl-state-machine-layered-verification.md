---
status: accepted
---

# flowctl 是确定性状态机，LLM Coordinator 只执行和兜底；验证按改动分层

前身最大的痛点是验证慢。如果推进逻辑写在 LLM 剧本里，剧本改一句就得真跑一个 Flow。决定（2026-12-16）：推进顺序、Route 选择、重试次数、何时开 Gate、resume 从哪里继续，都是 `flowctl` 里的纯函数，`flowctl next <ID>` 返回下一个动作；所有 orca 和 gh 调用都收在 `flowctl` 的适配层里。Coordinator 剧本只是「取动作 → 执行 → 等待 → 有意外就问人」的循环。LLM 留下来的价值是在标签页里和用户对话（Gate、中途改需求），以及读懂意外的报错。

验证分层，由 `flowctl verify` 按改动的文件自动选层：

- **L0**：`flowctl` 单元测试，用 JSON 样例数据，秒级；pre-commit 只跑这一层。
- **契约测试**：对本机真实的 orca 和 gh 跑只读命令，确认依赖的字段还在。Orca 或 gh 升级后跑。
- **L2**：`flowctl try <stage>` 在玩具仓库的固定起点状态上只跑一个 Stage，用最便宜的 Route。派发说明改了，或 mattpocock 升级后跑。
- **L3**：玩具仓库上的冒烟 Flow，所有 Stage 都用最便宜的 Route，讨论阶段用预先写好的回答，目标 10 分钟以内。只有剧本改了才跑。

L2 和 L3 交给后台 worker 跑，不阻塞用户。
多个后台命令在同一个 runner 里逐个运行，不并行，避免并发打爆模型端点和 GitHub API 额度（#102）。

## Considered Options

- **纯 LLM Coordinator（原 Q11）**：否决。每次改动都要真跑模型验证。
- **纯脚本 Coordinator**：否决。意外情况只能靠预先写好的分支处理，这正是前身膨胀的原因；同时还会失去在标签页里和用户对话的能力。
- **fake-orca 夹具**：否决。夹具要跟着 Orca 升级同步维护，契约测试直接对真实 orca 跑只读命令就够了。
