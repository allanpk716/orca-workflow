---
status: accepted
---

> 2026-12-22 起该 Tracker 更名为文件 Tracker（配置值 `files`，`local` 保留为别名），见 #113；切换规则见 ADR 0017。

# Tracker 抽象与本地模式：进度存在 Tracker 和 git 里

ADR 0002 规定 Flow 进度只存在 GitHub 和 git 里。公司内部很多团队不用 GitHub（有的用 GitLab/Gitea，有的根本没有远程仓库），本项目又要推广给其他团队，绑死 GitHub 等于把他们挡在门外。决定（2026-12-21，Flow #89）：

- 把 ADR 0002 的"GitHub"换成 **Tracker**：进度只存在 Tracker 和 git 里。0002 的其余结论（Flow issue 是锚点、子 issue 是票、显式 `flow:*`/`stage:*` 标签、评论标记、Coordinator 和 Worker 不持有必须保留的状态、不从历史推算进度）原样适用于每一种 Tracker。
- 所有 Tracker 读写收进 flowctl 里的一个 tracker 适配层，现有 GitHub 行为原样搬进 GitHub 适配器，另加 **Local tracker**。Worker 和 Design session 在两种模式下都只调 flowctl 的 tracker 子命令，不再直接用 `gh`，模板只有一套写法。
- 不逐个接 GitLab/Gitea：本地模式对所有人都可用，通用性最好。接口要让以后加 GitLab 适配器时不必改模板和状态机。
- 每个仓库必须由用户明确选定 Tracker（`git config [--global] flow.tracker github|local`，由 `/flow tracker` 编号菜单或安装时的提问代为设置）。不设默认值：未设置时开 Flow 类命令一律拒绝。Flow 进行中不切换 Tracker，也不做两种 Tracker 之间的数据迁移。
- Local tracker 存在 `$(git rev-parse --git-common-dir)/flow/` 下，不提交：所有 worktree 共享，没有"往哪个分支提交"的问题（这正是 0002 否决"仓库内文件"的理由）。编号沿用整数，issue 和票共用一套，`flow-<ID>`、`#票号`、`依赖: #N` 写法不变。
- 本地模式没有 PR 和 CI：跳过 PR Stage，可合并性用 `git merge-tree` 在本地判断，`/flow merge` 在本地 squash 合并进 base 分支，提交信息由 flowctl 生成；从不 push，有 `origin` 时只 fetch base 分支。

## Considered Options

- **每个平台写一个适配器（GitLab、Gitea…）**：否决。平台无穷多，每个都要维护契约测试；本地模式一次覆盖全部，以后真有需要再按同一接口补 GitLab。
- **本地文件提交进仓库（如 `.flow/`）**：否决。讨论期间往哪个分支提交、多个 Flow 并行在 main 上冲突，和 0002 当初否决的理由相同。
- **放在仓库外的用户目录**：否决。要自己维护"哪个目录对应哪个仓库"的映射；git 公共目录天然按仓库隔离、所有 worktree 共享。
- **自动探测模式（有 GitHub 远程且 gh 已登录就用 GitHub）**：否决。gh 掉登录时会悄悄写进本地，数据分裂。
- **本地模式保留一个 PR Worker 写合并说明**：否决。多一次模型调用，收益很小。

## Consequences

本地模式的风险和代价：

- **单机**：数据只在这台机器上，换机器或删掉 clone 就没了；没有备份，也不能多人协作同一个 Flow。
- **手机上看不到**：规格、讨论、审查 findings 只能在本机用 `/flow issue show` 或编辑器看。
- **没有 PR 审阅界面和 CI**：合并前只能本地看 diff；`/flow merge` 之后由用户自己决定是否 push。
- **git 公共目录对用户不显眼**：误删 `.git` 或重新 clone 会丢失全部 Flow 记录。
- 现有用户升级后必须选一次 Tracker（安装时会问）。
- 每个适配器都要过同一组 tracker 契约用例；新增 Tracker 操作时两边一起补。

修订（2026-12-22，#115）：pr stage 只在 GitHub 模式出现，其模板可以直接用 `gh` 做
CI 相关的读取与重跑（pr.md 的 `gh pr checks`，ci-fix.md 的 `gh run view` 与
`gh run rerun`）。这是「Worker 与 Design session 只调 flowctl 的 tracker 子命令」
的 GitHub 独有例外；文件 Tracker 不进入 pr stage，其余模板仍只有一套写法。
