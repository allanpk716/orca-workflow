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

## 复测记录

### 2026-12-20（Flow #77）

NUC10 与 train3060 各自在 Ubuntu 24.04 WSL2 里先完成完整功能 Flow 实测；#81
修复后，两台机器在 Flow #77 merge commit（source branch `67592f6`）上重测受影响步骤，结论均为「通过」。

| 机器 | Windows | WSL | Orca for Windows | codex | node | gh | orca-workflow | 用时 | 结论 |
|---|---|---|---|---|---|---|---|---|---|
| NUC10 | Windows 11 Pro 10.0.22621 | Ubuntu 24.04.1 LTS | 1.4.316 | 0.164.0 | v22.22.1 | 2.108.0 | Flow #77 merge commit (source branch `67592f6`) | 沿用首测 | 通过 |
| train3060 | Windows 10 Pro 22H2 (build 19045) | Ubuntu 24.04.5 LTS (WSL2) | 1.4.316 | 0.164.0 | v22.24.0 | 2.108.0 | Flow #77 merge commit (source branch `67592f6`) | 沿用首测 | 通过 |

用时沿用首测（首测在 `947fcdd` 上完成）：NUC10 start→merge 11m12s（从第一次 `/flow` 尝试算起 14m25s）；
train3060 start→merge 18m47s。

首测发现的本仓库问题均已由 #81 修复：README 补上 codex 里的 `$flow …`
调用写法、`check_for_update_on_startup` 等顶层键必须放在第一个 `[table]`
之前的说明，以及从零安装 Ubuntu-24.04 与配置 codex GLM 的做法。

外部问题（不在本仓库修复）：

- Orca for Windows 升级后，WSL host 里的 `orcad`/CLI 不会随之更新，需要手工部署并重启 WSL runtime。
- Orca for Windows 的 `/S` 静默安装第一次可能不生效，需先结束 `Orca.exe` 和 `orca-sidecar.exe` 再安装。
- Orca 1.4.316 的 CLI 没有 `host add`，添加 WSL host 只能在 GUI 里完成。

另记录：非交互 shell 的 PATH 在代跑 preflight 时再次出现，判定为代跑链路问题，不计入。
