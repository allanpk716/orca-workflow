---
status: accepted
---

# 切换 Tracker：不搬历史、有开着的 Flow 时禁止切换、文件 Tracker 编号接续

ADR 0013 要求每个仓库明确选定 Tracker，"Flow 进行中不切换"，但代码没有拦，`tracker set` 随时能改。用户以后想默认用文件 Tracker，已经用了很久 GitHub tracker 的仓库就要切过去。文件 Tracker 的编号原本从 1 开始，切换后新 Flow #5 会撞上 GitHub 时代留下的 `flow-5` 分支、worktree 和 objective 以 `flow-5: ` 开头的 Orca run，flowctl 会把它们当成新 Flow 的。决定（2026-12-22，Flow #113）：

- 切换只影响之后新开的 Flow。旧 Tracker 里的 issue、评论、PR 原样留作档案，不做导入命令（与 0013 一致）。
- 仓库里还有开着的 Flow issue（open，带 `flow:feature` 或 `flow:fix`，不论进行中还是已停止）时，`tracker set` 拒绝改变当前仓库实际生效的 Tracker 种类，并列出这些 Flow。旧 Tracker 查不了（例如 `gh` 未登录）也拒绝。两个方向都拦，不提供 `--force`。普通 issue 和子票不算。
- 例外（2026-12-22，第 2 轮审查取舍，第 4、5 轮修订）：当前生效 Tracker 是 GitHub、而仓库没有任何远端，或所有远端的主机都不是 github.com 或其子域名时，视为没有开着的 Flow，直接放行。先照常查询；查询失败（含 `gh` 未安装、未登录）时按远端判断，SSH 写法的远端先用 `ssh -G` 解析出真实主机，解析不了就仍拒绝。这类仓库不可能有 GitHub 上的 Flow，"恢复访问"永远做不到。这与规格"查询失败一律拒绝"有出入，是唯一例外。
- 文件 Tracker 第一次建 issue（还没有 `next-id`）时，起始编号取本地和 origin 远端跟踪的 `flow-N` 分支、HEAD 历史提交说明里 `#N` 的最大值再加 1；只用 git，不调 `gh`。已有的 `next-id` 不动，全新仓库仍从 1 开始。
- 推荐标记一律在文件 Tracker 上，但仍须用户明确选定，没有配置时不静默默认。

## Considered Options

- **导入 GitHub 的 issue 和评论**：否决。编号映射、PR 和 CI 状态都搬不过去，收益只是把档案换个地方放。
- **允许 `--force` 强行切换**：否决（用户拍板）。强切会让进行中的 Flow 在新 Tracker 里查无此号，只能人工收拾。手动改 git config 拦不住，也不写进文档。
- **切换时用 `gh` 取 GitHub 最大编号来定起始编号**：否决。`--global` 切换时并不经过每个仓库，起始编号必须在文件 Tracker 首次建 issue 时就地算出，只能依赖 git。
- **没有配置时默认用文件 Tracker**：否决。靠"没配置"运行的旧 GitHub 仓库升级后会突然看不见进行中的 Flow。

## Consequences

- 在 GitHub 上用过的仓库切到文件 Tracker 后，编号接着往下排（本仓库会从 #115 左右开始），不从 1 开始。
- `--global` 只检查当前仓库；其他依赖全局默认、还有开着的 GitHub Flow 的仓库，需要先用 `/flow tracker github` 单独设定。
