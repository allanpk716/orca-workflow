# 安装与配置排障

这篇给安装失败或配置后无法发起请求的用户和 agent：按症状找到原因、检查命令和修复方式。

| 症状 | 原因与修法 |
|---|---|
| Orca for Windows 升级了，但 WSL 里还是旧 `orcad` / CLI | 在 Orca「设置 → 远程主机」里对该 WSL 主机点「立即更新」（1.4.323 实测有此按钮） |
| 反复出现 429 / code 1302「已达到速率限制」，会话停在 `Retry failed after 3 attempts` | 同一个 key 的并发或速率超限。先在停住的会话里输入「继续」；再把 `~/.pi/agent/settings.json` 的 `retry.maxRetries` 调到 10（`scripts/bootstrap.sh` 会自动设置，新开的会话才生效），并用 `routes set max_workers 1` 限制并发，或把部分 Stage 换到另一家厂商 |
| WSL 里 `pi` / `npm` / `node` 指向 `/mnt/c/...`，或报 `node: not found` | 用到了 Windows 版。运行 `bash scripts/bootstrap.sh`，它会在 WSL 里装好并把 PATH 写进 `~/.profile` |
| 用了文件 Tracker，doctor 仍报 gh 未登录 | v1.6.1 及更早版本的误报；升级后不再检查 gh |
| Orca for Windows `/S` 静默安装第一次不生效 | 结束 `Orca.exe` 和 `orca-sidecar.exe` 进程，再带 `/S` 重跑安装器 |
| doctor 报 `wsl-path-codex`，或 `node` / `gh` / `git` / codex 报 `Missing optional dependency @openai/codex-linux-x64` | WSL 会追加 Windows PATH，非交互 shell 可能选到 `/mnt/c` 下的 Windows 二进制；把 WSL 安装目录（codex 是 `~/.npm-global/bin`）放到 PATH 前面，或在 `/etc/wsl.conf` 设 `[interop] appendWindowsPath=false` |
| 非交互 shell 找不到 `orca`，`~/.orca/cli/bin` 不在 PATH | 通过 Orca 的 WSL terminal 运行（Orca 会补 PATH），或把该目录加入登录 shell 启动文件 |
| doctor 或 preflight 报 Route 模型 / effort 不可用 | 换可用模型，或运行 `/flow routes` 后用 `routes set <stage> <agent> <model> <effort>` 修改 |
| `check_for_update_on_startup` 不生效 | 这是 TOML 顶层键，必须放在第一个 `[table]` 之前 |
| 请求返回 401 | key 无效、没有权限，或国内 / 国际 provider 选错；换正确 key 或带 / 不带 `-cn` 的 provider 后重跑 `setup verify --smoke` |
| 请求返回 402 | 余额不足或套餐额度不可用；到厂商控制台充值 / 确认套餐，再重跑 `setup verify --smoke` |
| `setup verify --smoke` 显示「未测」 | flow 没法替你测这一项（Claude 的第三方变量只在 Orca 设置里，或 Route 用到 dsh）。按该条的修法在 Orca 里新开会话发一句话，能正常回复才算通过 |
| `setup verify --smoke` 某条失败 | 先看该条 `fix`；再检查 Route 的 agent、模型、effort、provider 区域、key 和余额。修完后必须整条重跑，不要只看 `pi auth check` |
| Worker 因认证或余额错误被停 | 修好 key / 余额后运行 `/flow resume <ID>`；Coordinator 会从被停的位置继续 |
| doctor 报「PATH 上的 pi 不是真 Pi」 | PATH 上的 `pi` 被其他程序占用。人自行改名或卸载该命令，再安装 `@earendil-works/pi-coding-agent`；flow 不会覆盖已有命令 |
| dsh 的模型或 effort 不生效 | dsh 的 model / effort 只在 Orca 的 Chat 模式下生效；在 Orca 设置里把 dsh 设为 Chat 模式 |
| `flowctl version` 没显示刚发布的最新版本 | 最新版本检查有 24 小时缓存；运行 `flowctl version --refresh` |

返回：[安装与配置总览](README.md) / [项目 README](../../README.md)。
