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

### 2026-12-21（Flow #84 复测，7407e86）

#87 之后的审查修复改动了 Bootstrap 顺序、Step 5 Route preset 位置、Step 7 WSL `gh`
tarball 安装和 Step 12 key 机制（`experimental_bearer_token`），本次在 train3060
新建干净发行版 `Ubuntu-24.04-3` 复测。flow-84 未推 GitHub，经本地 bundle clone 到
`~/orca-workflow` 后把 origin 指回 GitHub（预期偏离）。驱动者按 Bootstrap order 先做
Step 4、codex 0.164.0 与 Step 12，再在该 host 的 Orca 终端开全新 codex 会话、只给
README，由它从 Step 3 接手。`[人工]` 步（Route preset 选 codex、gh 认证、git identity、
API key）由驱动者代答/代做，gh 凭证与 key 从 `Ubuntu-24.04-2` 复制。

| 机器 | Windows | WSL | Orca for Windows | codex | node | gh | orca-workflow | 用时 | 结论 |
|---|---|---|---|---|---|---|---|---|---|
| train3060 | Windows 10 Pro 22H2 (19045) | Ubuntu 24.04.5（新发行版 Ubuntu-24.04-3） | 1.4.316 | 0.164.0 | v22.24.0（nvm） | 2.108.0 | `7407e86`（Flow #84 分支） | Bootstrap→Step 15 约 7m；最小玩具 Flow 约 3m30s | 通过 |

结果：无救援，无 README 缺陷。agent 从 Step 3 接手时只核对已完成项；在 Step 5 停下
请人选 preset，codex preset 下正确跳过 Step 6、11；`gh` tarball 装到 `~/.local/bin`
无需 sudo，新 login shell 可找到；`install.sh` 缺表提示 → `routes init codex` 成功；
doctor 12/12 ok，L0 413/413，`preflight: ok`（含 Route 模型目录校验）。最小玩具 Flow
flow-toy-wsl29 #15 启动 Coordinator 后 stop 成功，未继续设计、实现或合并。

Step 12 补测：首轮的 codex 配置是从旧发行版整份复制的，随后把 `~/.codex/config.toml`
与 `models.json` 换成 README 示例原文（diff 证明只差 key 一行），`orca agent models
--agent codex --json` 返回 `glm-5.3`，`codex exec` 真实调用返回正常，`preflight: ok`。
#87 记录的 Step 10 env_key 与 models.json 示例问题至此确认已修复。

另记（harness 现象，不计 README 缺陷）：非交互 `bash -lc` 不加载 nvm（Ubuntu
`.bashrc` 非交互早退）；codex 0.164.0 提示 PATH 上无 bubblewrap，改用内置版本，不影响运行。
未覆盖：macOS 的 `gh` release zip 回退路径（WSL 上无法验证）。

### 2026-12-23（Windows 适配评估：WSL 路线、文件 Tracker、原生 Windows 摸底、Flow 进度插件）

两台机器先在 main `298a749` 上评估，再在分支 `windows-plugin-bridge`（`71c95cb`）上复测。

| 机器 | Windows | WSL | Orca for Windows | node（WSL） | orca-workflow | L0（WSL） | 文件 Tracker 冒烟（`npm run file-smoke`） | 结论 |
|---|---|---|---|---|---|---|---|---|
| NUC10 | Windows 11 | Ubuntu 24.04（WSL2） | 1.4.316 | v22.22.1 | `298a749` → `71c95cb` | 734/734 → 740/740 | 2m22s / 2m09s 通过 | 通过 |
| train3060 | Windows 10 22H2 | Ubuntu 24.04（WSL2） | 1.4.316 | v22.24.0 | `298a749` → `71c95cb` | 734/734 → 740/740 | 4m01s / 18m30s 通过 | 通过 |

结论：WSL2 路线在最新代码上仍然可用，文件 Tracker 在 WSL 里能跑完整个 Flow（建票、实现、本地合并），
全程不碰 GitHub。支持范围不变：Flow 只在 WSL 里执行。

原生 Windows 摸底（不改变决定，只记录现状）：`statusModel`、`tracker set files`、`status` 可在原生
Windows 跑通（Flow 进度插件读本机项目就靠它）；原生 L0 在 `298a749` 上 640–643/734 通过，失败主要来自
CRLF、路径分隔符、测试里的 POSIX 假二进制，以及文件 Tracker 锁在 NTFS 上 rename 撞已有目录时返回 `EPERM`。
`71c95cb` 修了其中可以低成本修的部分：`.gitattributes` 统一 LF，锁把 `EPERM`/`EACCES` 当作竞争，
`npm test` 去掉 cmd 不认的单引号。之后原生 cmd 下 691/790 通过。

同批改动：

- `flowctl status --json`：输出 statusModel 加 `flowctlVersion`。Flow 进度插件 v0.4.0 在 Windows 上经
  `wsl.exe --exec` 调用它，读取 WSL 里的 Flow（此前插件只看 Windows 本机项目，官方 WSL 用法下插件没有用处）。
  train3060 实测插件显示了 WSL 里的 GitHub Flow 与文件 Tracker Flow。
- doctor：在 WSL 里，`codex`/`node`/`gh`/`git` 解析到 `/mnt/` 下的 Windows 版时给出 warn。实测非交互
  shell 下 `codex` 命中 `/mnt/c/.../npm/codex`，报 `Missing optional dependency @openai/codex-linux-x64`。
- e2e `cleanupFileMode`：结束时注销临时仓库的 Orca project setup。此前每次 file-smoke 都会在 Orca 项目
  列表里留下一个 `/tmp/orca-flow-file-*`。

外部问题（不在本仓库修复）：NUC10 上 Orca for Windows 到 WSL 的环境桥断开，Orca 显示「启动失败」：
`An orcad (pid …) is running in this distro but is not the recorded one`。原因是 12-21 手工部署的
`orcad-1.4.316` 与 Orca 记录的 `orcad-active.json`（0.1.0）不一致；需要结束该 orcad 后在设置→远程主机里
重新连接。

### 2026-12-26（从零安装：GLM 讨论、DeepSeek 实现，由 agent 自动完成）

两台机器先卸载旧的 flow、技能、Route table 和插件，再把 Orca for Windows 从 1.4.316 升到 1.4.323，在新建的 `Ubuntu-flow`（Ubuntu 24.04）发行版里从零安装。支持范围不变。

| 机器 | Windows | 文档 | 安装员 | 结论 |
|---|---|---|---|---|
| NUC10 | Windows 11 | v1.6.1 的方案 A | 人工准备 WSL 后，由 WSL 里的 Pi（glm-5.3）执行 | 能装完，但暴露下列问题；修 Pi 重试后 Flow 从启动跑到本地合并 |
| train3060 | Windows 10 22H2 | 新的 `docs/setup/windows.md` | Windows 侧的 codex（glm-5.3），只给文末那段 prompt | 没有返工地装完，约 10 分钟，只在输入 key 时停下；doctor 0 fail，冒烟全过，插件 running。安装员自己 3 次因智谱 429 退出，每次发「继续」后接着做（不计入时间的前两次发生在动手之前） |

NUC10 上发现、本次修掉的问题：

- 旧文档没有 Windows 从零路线：建 WSL 用户、加 Orca 主机、非交互 shell 的 PATH 都没写清。全新 WSL 里 `pi`、`npm`、`codex` 会命中 `/mnt/c` 下的 Windows 版。现在由 `scripts/wsl-bootstrap.sh` 处理。
- Pi 里的 GLM 常把 `/skill:flow <需求>` 当成直接写代码的指令。同一段需求各跑 8 次，旧 SKILL.md 有 2 次启动 Flow、5 次直接改代码；改写开头后 7 次启动、0 次改代码。
- 文件 Tracker 的 Worker 收到的是 `/flow issue show N`，它不是 shell 命令。DeepSeek 用 `find / -name flow` 去找，在 WSL 里扫 `/mnt/c`，卡了 4 分钟以上，由人结束该进程后才继续。模板改为给出完整的 flowctl 命令。
- 智谱 429（code 1302）时 Pi 默认重试 3 次就停，Coordinator 静默卡住。bootstrap 把重试调到 10 次。
- `./install.sh` 缺 mattpocock-skills 会失败；文件 Tracker 下 doctor 仍因 gh 未登录而报 fail。

仍然需要人做：装好并登录 Orca、首次安装 WSL 时的 UAC 与重启、输入 API key。Orca 里添加 WSL 主机没有 CLI；train3060 上 agent 用 `orca computer` 代点成功。首次安装 WSL 的提权与重启路径没有实测，两台机器都已有 WSL。
