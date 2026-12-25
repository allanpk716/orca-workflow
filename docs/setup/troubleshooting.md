# 安装与配置排障

这篇给安装失败或配置后无法发起请求的用户和 agent：按症状找到原因、检查命令和修复方式。

| 症状 | 原因与修法 |
|---|---|
| Orca for Windows 升级了，但 WSL 里还是旧 `orcad` / CLI | Orca 不会自动更新 WSL 侧部署；手动把 Orca CLI/runtime 部署进 WSL，并重启 WSL runtime |
| Orca for Windows `/S` 静默安装第一次不生效 | 结束 `Orca.exe` 和 `orca-sidecar.exe` 进程，再带 `/S` 重跑安装器 |
| doctor 报 `wsl-path-codex`，或 `node` / `gh` / `git` / codex 报 `Missing optional dependency @openai/codex-linux-x64` | WSL 会追加 Windows PATH，非交互 shell 可能选到 `/mnt/c` 下的 Windows 二进制；把 WSL 安装目录（codex 是 `~/.npm-global/bin`）放到 PATH 前面，或在 `/etc/wsl.conf` 设 `[interop] appendWindowsPath=false` |
| 非交互 shell 找不到 `orca`，`~/.orca/cli/bin` 不在 PATH | 通过 Orca 的 WSL terminal 运行（Orca 会补 PATH），或把该目录加入登录 shell 启动文件 |
| doctor 或 preflight 报 Route 模型 / effort 不可用 | 换可用模型，或运行 `/flow routes` 后用 `routes set <stage> <agent> <model> <effort>` 修改 |
| `check_for_update_on_startup` 不生效 | 这是 TOML 顶层键，必须放在第一个 `[table]` 之前 |
| 请求返回 401 | key 无效、没有权限，或国内 / 国际 provider 选错；换正确 key 或带 / 不带 `-cn` 的 provider 后重跑 `setup verify --smoke` |
| 请求返回 402 | 余额不足或套餐额度不可用；到厂商控制台充值 / 确认套餐，再重跑 `setup verify --smoke` |
| `setup verify --smoke` 某条失败 | 先看该条 `fix`；再检查 Route 的 agent、模型、effort、provider 区域、key 和余额。修完后必须整条重跑，不要只看 `pi auth check` |
| Worker 因认证或余额错误被停 | 修好 key / 余额后运行 `/flow resume <ID>`；Coordinator 会从被停的位置继续 |
| doctor 报「PATH 上的 pi 不是真 Pi」 | PATH 上的 `pi` 被其他程序占用。人自行改名或卸载该命令，再安装 `@earendil-works/pi-coding-agent`；flow 不会覆盖已有命令 |
| dsh 的模型或 effort 不生效 | dsh 的 model / effort 只在 Orca 的 Chat 模式下生效；在 Orca 设置里把 dsh 设为 Chat 模式 |
| `flowctl version` 没显示刚发布的最新版本 | 最新版本检查有 24 小时缓存；运行 `flowctl version --refresh` |

返回：[安装与配置总览](README.md) / [项目 README](../../README.md)。
