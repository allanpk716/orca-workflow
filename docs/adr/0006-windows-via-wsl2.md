---
status: accepted
---

# Windows 只经 WSL2 支持；不依赖 Claude Code 也能安装；日常只靠 Linux CI

ADR 0001 规定 v1 只支持 macOS，并把"范围外扩到 Windows"列为前身臃肿的根因之一。Flow #29 评估了 Windows（2026-12-19）：Orca、Claude Code、codex 都能在原生 Windows 上跑，Orca 也能把 WSL2 发行版当作 host（git、文件、终端都在 Linux 里，并在 WSL 终端里自动提供 `orca` CLI）。原生 Windows 要改约 80–180 行，同时支持 PowerShell、cmd、Git Bash 要 100–250 行以上，涉及 `orca.exe` 与 `.cmd` 的 spawn 限制、HOME/XDG 路径、目录 symlink 权限、Orca `path:` 选择器、POSIX 环境变量前缀命令、shell 单引号包 JSON。第一次打通要几个小时，之后每次手工冒烟 30–60 分钟。WSL2 路线几乎不用改代码，平台差异只剩 macOS 与 Linux 之间的那一点。

决定（用户拍板）：

- 支持范围：macOS，以及 Windows + WSL2（Orca for Windows 以 WSL2 作 host，仓库、工具链和 agent 全部在 WSL 里）。原生 PowerShell/cmd 不支持，也不宣称支持一般 Linux 桌面。部分取代 ADR 0001 的"只支持 macOS"。
- Claude Code 账号只在主力 Mac 上登录。其他机器上不能依赖 Claude Code：mattpocock skills 可以来自一份按 `UPSTREAM` 固定 sha 的 git checkout，不必来自 Claude 插件注册表；Route 用 codex 的 GLM / deepseek-flash 系列。仓库的默认 Route 不变。
- 验证：日常只靠 GitHub Actions `ubuntu-latest` 跑 L0 和预算检查。WSL 真机冒烟只在引入本支持时做一次（合并前由人在 Gate 完成），之后只在有人报出 WSL 问题时才重做，不设自动触发。兼容代码计入 2000 行预算，不加 Windows 专属功能。

## Considered Options

- **原生 Windows**：否决。代码大约是 WSL2 路线的 10 倍，还要长期维护三种 shell 的引号差异，正是 ADR 0001 想避免的范围外扩，而且每次验证都要上 Windows 真机。
- **只保证 Node 部分跨平台，并要求 Git Bash**：否决。Orca 和 codex 在 Windows 上默认用的 shell 都不是 Git Bash，这样只能保证单测能过，不能保证整个 Flow 能跑。
- **在 WSL 里装 Claude Code 但不登录，只用来装插件**：否决。是否需要登录没有验证过，而且为了插件缓存去装一个用不到的 CLI 不合适。

## Consequences

- WSL 里要单独装一套 node、gh、codex，并分别完成登录和 GLM 配置；这些写进 README，由用户完成。
- 新增 Linux CI 之后，macOS 只由本地 pre-commit 覆盖。
