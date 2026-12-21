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
修复后，两台机器在 Flow #77 分支 `67592f6` 上重测受影响步骤（该提交随 Flow #77 squash 合并进 main），结论均为「通过」。

| 机器 | Windows | WSL | Orca for Windows | codex | node | gh | orca-workflow | 用时 | 结论 |
|---|---|---|---|---|---|---|---|---|---|
| NUC10 | Windows 11 Pro 10.0.22621 | Ubuntu 24.04.1 LTS | 1.4.316 | 0.164.0 | v22.22.1 | 2.108.0 | `67592f6`（Flow #77 分支，随 Flow #77 合并） | 沿用首测 | 通过 |
| train3060 | Windows 10 Pro 22H2 (build 19045) | Ubuntu 24.04.5 LTS (WSL2) | 1.4.316 | 0.164.0 | v22.24.0 | 2.108.0 | `67592f6`（Flow #77 分支，随 Flow #77 合并） | 沿用首测 | 通过 |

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

### 2026-12-21（Flow #84 冷启动验收，#87）

train3060 新建干净发行版 `Ubuntu-24.04-2`（机器已有同名发行版，故 `wsl --install -d
Ubuntu-24.04 --name Ubuntu-24.04-2`；建默认用户与 wsl.conf 由驱动者以 root 代跑），
Orca for Windows 里经 `orca computer`（accessibility 自动化）完成"添加 WSL 发行版"，
随后在该 host 的 Orca 终端里开全新 codex 会话，只给 flow-84 分支 README，由它从
Step 3 接手。除 `[人工]` 步（gh 认证、git identity、Route preset、API key 写入，
全部由驱动者代答/代做）外，出现以下介入点；preflight 与玩具 Flow 本身通过。

| 机器 | Windows | WSL | Orca for Windows | codex | node | gh | orca-workflow | 用时 | 结论 |
|---|---|---|---|---|---|---|---|---|---|
| train3060 | Windows 10 Pro 22H2 (19045) | Ubuntu 24.04.5（新发行版 Ubuntu-24.04-2） | 1.4.316 | 0.164.0 | v22.24.0（nvm） | 2.108.0 | `4b2dd09`（Flow #84 分支） | 安装（Step 3→14）12m；玩具 Flow start→merge 9m | 有问题（缺陷见下与 #87 评论；`preflight: ok` 与 Flow 通过） |

玩具 Flow：flow-toy-wsl29 #12 → 设计拆票 #13 → 实现（commit 0e79a693）→ 审查 →
PR #14 → `$flow merge`（squash 合并、清理）。doctor 12/12 ok，L0 401/401。

发现（README 与本仓库缺陷，明细见 #87 评论）：

1. README Step 4 的 `curl …install.sh | sh` 被 nvm v0.40.3 拒绝（要求 pipe 给 bash）。
2. Bootstrap 顺序在 WSL 上断裂：新 host 无任何 agent CLI 且 Orca 不自动部署，第一个
   codex 会话本身依赖 Step 10 的 provider 配置才能工作。
3. Step 10 的 env_key 方案与 Orca 探测不兼容：orcad 非 login shell 启动，读不到
   `~/.profile` 的 `ZAI_API_KEY`，`orca agent models` 报 provider signed out；agent 按
   README 把 bearer token 改成 env_key 会让 preflight 失败（本机保留
   `experimental_bearer_token` 的完整配置才能通过探测）。
4. Step 10 的 models.json 最小示例不被 codex 0.164 接受；需完整 catalog 结构
   （`supported_reasoning_levels` 为对象数组、含 `context_window` 等字段）。
5. flowctl `routes init` 在 `~/.config/orca-workflow/` 不存在时 ENOENT 崩溃
   （#85 引入，未建父目录；本次由 agent 自行 mkdir 绕过）。

另记（验收 harness 现象，不计 README 缺陷）：

- codex sandbox 逐命令批准；doctor/preflight 的 gh 探测在未批准的 sandbox 网络下
  报假阴性（logged out），需 `bash -lc` 或批准后运行。
- Orca `terminal send` 偶发丢失长文本消息（短消息稳定；重发即达）。
- WSL 下 `~/.profile` 写 API key 的做法实测有效：新开 Orca 终端
  `printenv ZAI_API_KEY` 为 set（验收点确认）。
