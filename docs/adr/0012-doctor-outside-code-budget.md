---
status: accepted
---

# doctor.mjs 独立于 flowctl 与代码预算

新机器（尤其 Windows）接入 orca-workflow 时需要先知道自己缺什么：Node 版本、git 身份、gh 登录、orca CLI、技能安装（软链或复制）、Route 表、codex 模型目录覆盖、UPSTREAM 固定版本。`flowctl preflight` 覆盖其中一部分，但它有副作用（注册 repo、创建 label）、断言软链（复制安装路线直接失败）、且每加一项检查都消耗 flowctl.mjs 的代码预算（ADR 0011 的 5000 行，当前 3539）。

决定（2026-12-21，用户拍板）：新增 `skills/flow/doctor.mjs`——独立的只读环境体检，零副作用，退出码 0/1，每项失败都带 fix 提示。刻意满足两个约束：

- **不改 flowctl.mjs 一行**（行数不变），也不把 doctor.mjs 加入 `test/budget.mjs` 的 CODE_FILES。doctor 是安装期工具而非 Flow 运行时，不应挤占 flowctl 的复杂度预算；预算测试的口径（flowctl + 安装脚本）保持不变。
- 复用 flowctl.mjs 的既有导出（`MATTPCCOCK_SKILLS`、`parseRoutes`），不复制常量，把两边的漂移面压到最小。flowctl 有 `invokedDirectly()` 入口守卫，被 import 无副作用。

判断逻辑全部是纯函数，由 `test/doctor.test.mjs` 覆盖；I/O 只出现在收集段。doctor.mjs 自身保持精简（约 300 行以内）；若未来明显膨胀，再议是否纳入预算或拆分。

与 preflight 的分工：doctor 回答"这台机器还缺什么"（装前/装后随时可跑），preflight 回答"这个目标仓库可以开 Flow 了吗"（注册 repo、建 label，是 start 的一部分）。复制安装路线（无软链）上 preflight 会失败，doctor 对该路线给出明确警告与升级指引（版本漂移检测：比对技能目录与本仓库的 flowctl.mjs）。

## Considered Options

- **往 flowctl preflight 里加检查**：否决。有副作用不符合"随时自检"，且吃预算、违背用户"不动 flowctl 行数"的约束。
- **只写 README 清单**：否决。README 已有静态清单（Prerequisites 表），但不会探测实际状态；Windows 用户需要的是逐项"缺什么+怎么修"。
- **纳入 CODE_FILES 一起算预算**：否决。预算的目的是控制 flowctl 复杂度；工具脚本混入会让预算口径失去指向性。
