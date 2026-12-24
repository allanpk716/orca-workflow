# orca-workflow

用户在任意 agent 会话里触发一次开发流程，流程按阶段自动推进，每个阶段跑在用户指定的 agent 和模型上；贵模型只花在讨论、审查等需要判断的地方。

## Language

**Flow**:
一次从触发到合并的完整开发流程。分两种：功能 Flow（从讨论开始）和修复 Flow（从诊断开始）。
_Avoid_: pipeline, 管线, wave, 波次

**Flow issue**:
Flow 启动时在 Tracker 里建的 issue，是 Flow 的锚点：功能 Flow 的规格写在它的正文里，修复 Flow 的诊断报告也写在这里；票是它的子 issue。

**Tracker**:
存放 Flow issue、票、评论和标签的地方。有两种：GitHub tracker（GitHub Issues）和文件 Tracker（issue、票、评论存为本机 git 公共目录下的 Markdown 文件，不用 GitHub）。每个仓库必须由用户明确选定一种；仓库里还有开着的 Flow issue 时不能切换。
_Avoid_: backend, 后端, 存储

用词约定："本地/本机"只用于状态快照缓存和本机运行时状态，不再用来指 Tracker 的种类。

**文件模式**（File mode）:
仓库选定文件 Tracker 时的工作方式：issue、票、评论和标签存放在不提交的文件里；没有 PR 和 CI，合并在本机完成，不会自动 push。
_Avoid_: 本地模式, Local mode, Local tracker, 离线模式, offline mode

**切换 Tracker**:
把仓库改用另一种 Tracker。只影响之后新开的 Flow，旧 Tracker 里的 issue、评论和 PR 原样留作档案，不搬运；仓库里还有开着的 Flow issue 时不允许切换。
_Avoid_: 迁移, 导入

**Flow ID**:
Flow issue 的编号，一个 Flow 唯一且终身不变的标识。
_Avoid_: 短名, run id

**Ticket**:
to-tickets 从规格拆出的一张实现票，是 Flow issue 的子 issue，可以带阻塞关系。
_Avoid_: task, 任务

**Shared conventions**（共享约定）:
规格里单独一节写死的、多张票共用的名字和接口（标识符、函数签名、数据字段、标签和评论标记、用户可见文案）；票只引用这一节，Worker 照用，不自己起名。
_Avoid_: 命名约定, naming spec

**Human ticket**（人工票）:
必须由人在实现中途完成的票，例如拿凭证、对中间产物做真机验收；Coordinator 不会把它派给 Worker。大多数在设计时建；审查阶段用户在取舍里选了人工选项时，也会自动建一张。等人完成人工票不属于 Gate，也不算失败。能在设计时拍板的事不开人工票；合并后才能做的事不建成票。
_Avoid_: 手工票, manual ticket

**Ready ticket**（就绪票）:
开着、没被放下、并且 Flow 内的所有 blocker 都已关闭或放下的票。实现阶段每次只派一张就绪票，人工票除外。

**Progress report**:
Coordinator 对整个 Flow 进度的汇报：有事件时立即发出，没有事件时按固定间隔发出。
_Avoid_: heartbeat, 心跳

**Next steps**（下一步清单）:
`/flow` 列出的、需要用户处理的事，每项是"现状 → 命令或动作"，由 flowctl 确定性算出，按建议顺序排列（编号 1 最该先做）；只有用户选了某一项才执行，从不替用户挑。
_Avoid_: todo, 待办

**Dependency note**（依赖登记）:
issue 正文或评论里以 `依赖: #N` 开头的一行，表示这张 issue 要等 #N 关闭后才该开 Flow。由用户登记，Next steps 只读、不推断；没满足的未接手 issue 列在"等待中"，不给命令。
_Avoid_: blocker（那是票之间的原生依赖）, 前置

**Watch**:
每个仓库最多一个的纯终端标签页，按固定间隔重画下一步清单；只显示，不执行任何动作，也不调用模型。它和 Progress report 不同：Progress report 只针对一个 Flow，写在 Flow issue 上。
_Avoid_: 监控会话, monitor

**Stage**:
Flow 里的一个阶段，例如讨论、实现、审查、诊断；每个 Stage 由一个 Worker 完成。
_Avoid_: phase, step

**Route**:
某个 Stage 用哪个 agent、哪个模型、哪种思考强度的设定。格式为 `agent / model / effort`，模型 id 可含 `/`。
_Avoid_: launcher profile, 档案, judgment model, worker model

**Supported agent**（支持的 agent）:
flow 允许写进 Route 的 agent，固定为 claude、codex、pi、dsh（ADR 0019）。
_Avoid_: 插槽、Orca agent 列表

**Agent backend**（agent 接入）:
某个 agent 实际调用哪家厂商的模型；claude、codex 按整个 agent 接一家，pi 可每条 Route 各选一家，dsh 固定接 DeepSeek。
_Avoid_: provider 设置、后端服务

**Provider recipe**（厂商配方）:
仓库内的厂商数据表，写明每家能接哪些 Supported agent、端点、推荐模型和验证状态；setup 向导据此生成配置与 Route（ADR 0019）。
_Avoid_: 模型清单、provider 列表

**Route table**:
所有 Stage 的 Route 合在一起的、属于用户的设定。

**Route preset**:
预先拟好的一整张 Route table 模板（例如全用 Claude、全用 codex、两者混合），供用户首次配置时挑选；挑哪个由人决定，选定后写成用户自己的 Route table。
_Avoid_: 默认表, default routes

**Coordinator**:
用便宜模型推进一个 Flow 的 agent：按 Route 派发下一 Stage、等它完成、转交结果、把要人决定的事交给用户。它不做判断。
_Avoid_: orchestrator, 编排者, supervisor, 总控

**Worker**:
被 Coordinator 派去完成一个 Stage 的 agent 会话。
_Avoid_: External worker, 子代理

**Design session**:
讨论 Stage 的 Worker：一个交互式会话，用户在其中实时参与 grill。

**Change request**（改需求）:
实现中途，用户在 Coordinator 标签页提出的需求增删或修改（要做什么、验收标准）。Coordinator 不判断内容，原话转交，Flow 退回讨论，由 Design session 修订规格和票。
_Avoid_: 需求变更单, CR

**操作指令**（Operation instruction）:
用户在 Coordinator 标签页说的、只要求推进 Flow 的话，例如"继续""重跑""接着派票""#60 已人工关闭，继续"。Coordinator 只重新开始循环，不当成 Change request，也不改 Stage。分不清是操作指令还是 Change request 时，问用户一次。
_Avoid_: 命令, command

**Worker 上限**（Global worker limit）:
整台机器上同时运行的 Worker 最多几个，由用户设定，跨 Flow、跨仓库共用；macOS 主机和 WSL 主机各算各的。Design session 和 Coordinator 不占名额。没设就不限。
_Avoid_: 并发池, slot, 配额

**全局排队**（Global queue）:
Worker 上限已满时，Flow 等名额空出来再派下一个 Worker 的状态。它不是 Gate，也不算失败，名额空出后自动继续；不保证先来先派。
_Avoid_: 并发池, slot, 配额, 限流失败

**状态缓存**（Status cache）:
同一台机器上所有 GitHub 读取方（Watch、`/flow`、面板、Coordinator）共用的一份按 issue 记录的 GitHub 读取结果。每次使用前先做一次变化检测，只重读 GitHub 上变了的部分；它从不代替 GitHub 回答"现在是什么状态"。只在 GitHub tracker 下存在。它不是 Flow 进度，丢了不损失任何信息，下次读取时从 GitHub 重建。
_Avoid_: 快照, snapshot（已指 Progress report 的快照）, 本地记录, 本地模式（那是 Local tracker）

**变化检测**（Change probe）:
读取 GitHub 之前先问一次"这个仓库的 issue/PR 自上次以来有没有变"；没变时不花 GitHub 额度，直接用状态缓存。
_Avoid_: 轮询, poll, 心跳

**自适应节流**（Adaptive throttling）:
本机根据 GitHub 回报的整个账号剩余额度，自动拉长 Watch 等刷新的间隔；各机器不互相协调，各自按账号真实余量收敛。剩余为零时进入限流冷却。
_Avoid_: 限速, 退避, backoff

**限流冷却**（Rate-limit cooldown）:
本机发现 GitHub 限流后，到恢复时间之前不再向 GitHub 发任何读写请求的状态；整台机器共用，各主机各自发现。它不是 Gate，也不算失败，到点自动恢复。
_Avoid_: 配额耗尽, 限流失败, 熔断

**Gate**:
Coordinator 停下来等用户决定的点，例如合并前确认、Worker 重试后仍失败、合并冲突解决不了。
_Avoid_: 停车, park, 拍板

**Finding**:
审查 Worker 在一轮审查里报出的一条问题，带严重程度（重要/次要）、来源（新发现/回归/未修好）和修复规模（小/中/大）。
_Avoid_: issue, 问题单, comment

**回归**（Regression）:
由本 Flow 上一轮 review-fix 引入的 Finding。第 1 轮审查不会有回归。
_Avoid_: 退化

**取舍**（Tradeoff）:
审查 Worker 提出、必须由人拍板的一个问题：先交代背景，再给出几个选项，每个选项注明类型（改代码 / 不改 / 人工）、要做什么和代价，最后写审查者倾向哪个。它不是 Finding，修复 Worker 不能自己决定。用户选定后，同一件事在本 Flow 的后续轮次里不再提出。
_Avoid_: tradeoff question, 权衡项, 待决事项

**面板插件**（Panel plugin）:
flow-orca-plugin：Orca 侧边栏里只读显示多个仓库 Flow 状态的插件。它是独立仓库，有自己的发布版本，和 orca-workflow 分开升级。
_Avoid_: flow orca 插件, 扩展, extension

**发布版本**（Release tag）:
仓库远端形如 `vX.Y.Z` 的 tag；"最新版本"指其中按 semver 最大的一个。orca-workflow 和面板插件各有各的发布版本；GitHub Release 不算数。
_Avoid_: release, 发行版

**开发检出**（Development checkout）:
HEAD 里有还没进入任何发布版本的提交的 orca-workflow 检出，例如正在开发的 main。升级命令不动它，由人自己管理。
_Avoid_: dev 环境, 开发版

**升级**（Upgrade）:
把本机的 orca-workflow 检出或面板插件换到某个发布版本；指定更旧的版本就是回退。只由用户发起：Flow 只提示有新版本，从不自动升级。
_Avoid_: update, 更新, 同步
