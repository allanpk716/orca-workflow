# Windows 从零安装（给 agent 执行）

这篇给在 **Windows 上**运行的 AI agent（任意一个能执行命令的 agent 都行），从一台干净的 Windows 装到能跑 Flow。它也说明哪几步必须由人来做。

## 先弄清结构

| 位置 | 装什么 |
|---|---|
| Windows | Orca 桌面版；Flow 进度插件（可选） |
| WSL2 里的 Ubuntu | orca-workflow、Node、Pi、你的项目仓库；Flow 的所有命令都在这里跑 |

原生 Windows（cmd / PowerShell / Git Bash）不能跑 Flow（ADR 0006）。不要在 Windows 侧运行 `install.sh`，也不要把仓库放到 `/mnt/c`。

## 人要做的事

开始前先把下面这张表告诉用户，一次说清：

| 事项 | 什么时候 |
|---|---|
| 安装 Orca 桌面版并登录 | 开始前 |
| 告诉 agent：账号有哪些（如 GLM Coding Plan、DeepSeek）、git 用的名字和邮箱、项目在哪、用文件 Tracker 还是 GitHub | 开始前 |
| 机器上没有 WSL 时，在 UAC 弹窗点「是」，并重启一次 | 第 1 步 |
| 在 Orca 里添加 WSL 主机（agent 可以先试着代点） | 第 3 步 |
| 在弹出的窗口里粘贴 API key；绝不贴进对话 | 第 4 步 |

没特别要求时用**文件 Tracker**：不需要 GitHub 账号，也不需要 `gh`。

## 给 agent 的命令规则

- 下文命令在 PowerShell 里执行。`$D` 是发行版名，每开一个新 shell 都要重新赋值：`$D = "Ubuntu-24.04"`。
- 在 WSL 里执行命令统一写成 `wsl -d $D --cd ~ --exec bash -lc '<命令>'`。必须带 `--exec`，否则默认 shell 会先展开一遍 `$`。
- `<命令>` 里不要再出现双引号或 `$`，PowerShell 5.1 会弄坏它们。命令复杂时，把脚本写成文件（UTF-8 无 BOM、LF 换行），再运行 `wsl -d $D --exec bash /mnt/c/<路径>/x.sh`。
- `wsl -l -v` 输出是 UTF-16，看起来会夹杂空字符；先执行 `$env:WSL_UTF8 = "1"` 就正常了。

## 第 0 步：检查现状

```powershell
$env:WSL_UTF8 = "1"
orca --version        # 需要 1.4.316 或更高，推荐 1.4.323 或更高
orca status --json    # result.app.running 应为 true
wsl --version
wsl -l -v
```

- 找不到 `orca`：Orca 没装，或装完后没有开新终端。请用户安装、打开并登录 Orca，再开一个新终端。
- `wsl --version` 报错：WSL 没装或太旧，从第 1 步开始。
- 已经有 VERSION 为 2 的 Ubuntu：可以直接用。把 `$D` 设成它的名字，跳到第 1 步末尾的检查。`docker-desktop` 不算。

## 第 1 步：准备 Ubuntu 发行版

```powershell
wsl --install -d Ubuntu-24.04 --no-launch
```

- 机器第一次装 WSL 时要管理员权限和重启：用 `Start-Process wsl -Verb RunAs -ArgumentList '--install','-d','Ubuntu-24.04','--no-launch'`，请用户点「是」，再请用户重启，重启后从第 0 步继续。
- 下载很慢或失败时加 `--web-download` 重试。
- 想和已有的 Ubuntu 分开时加 `--name <新名字>`（需要 WSL 2.4.4 或更高），后面的 `$D` 用这个新名字。
- 旧版 WSL 不认 `--no-launch` 时，先运行 `wsl --update`。

`--no-launch` 跳过了交互式建用户，所以用 root 建一个普通用户并设为默认（用户名可以换）：

```powershell
$D = "Ubuntu-24.04"
wsl -d $D -u root --exec useradd -m -s /bin/bash -G sudo dev
wsl --manage $D --set-default-user dev
```

`wsl --manage` 不支持 `--set-default-user` 时，改 `/etc/wsl.conf`：写入 `[user]` 和 `default=dev` 两行，再运行 `wsl --terminate $D`。

检查：下面的命令必须输出普通用户名，不能是 `root`。

```powershell
wsl -d $D --cd ~ --exec whoami
```

这个用户没有密码，不能用 `sudo`；需要 root 时用 `wsl -d $D -u root --exec …`。后面的步骤都不需要 root。

## 第 2 步：在 WSL 里装好 Node、Pi 和 flow

```powershell
wsl -d $D --cd ~ --exec git clone https://github.com/allanpk716/orca-workflow.git
wsl -d $D --cd ~ --exec bash orca-workflow/scripts/wsl-bootstrap.sh --tracker files --name "<名字>" --email "<邮箱>"
```

脚本可以重复运行。它会装 Node 22 和真 Pi、写好 PATH、调高 Pi 遇到限速时的重试次数、设置 git 身份（已有的不覆盖）、安装 flow 技能、设置默认 Tracker。用户选 GitHub 时把 `files` 换成 `github`，并按[逐步清单](manual-install.md)第 7、8 步在 WSL 里装 `gh`、请用户登录。

- 名字和邮箱必须来自用户，不要编造。
- clone 失败多半是网络问题：先重试；仍然不行就问用户有没有代理。WSL 默认不走 Windows 的系统代理。

检查：两个路径都必须以 `/home/` 开头。出现 `/mnt/c/` 说明用到了 Windows 版本，重跑脚本。

```powershell
wsl -d $D --cd ~ --exec bash -lc 'command -v node pi'
```

## 第 3 步：把发行版加成 Orca 的 WSL 主机

```powershell
orca environment list
```

列表里已经有 `<发行版名> (WSL)` 就跳过。否则在 Orca 界面里操作，目前没有对应的 CLI 命令：

> 设置 → 远程主机 → WSL 主机 → 添加 WSL 发行版 → 选中发行版 → 启动并添加，等 1 分钟左右，直到显示已连接。

agent 可以先用 Orca 自带的界面自动化代点，点两三次不成功就请用户来点：

```powershell
orca computer get-app-state --app Orca --no-screenshot --max-elements 900   # 找到按钮前面的编号
orca computer click --app Orca --element-index <编号> --no-screenshot       # 每点一次都重新取编号
```

检查：下面的命令能打印版本号。

```powershell
wsl -d $D --cd ~ --exec bash -lc 'orca --version'
```

## 第 4 步：由人输入 API key

每家厂商开一个窗口，让用户在窗口里粘贴 key 并回车。provider id 见 [new-user-pi.md](new-user-pi.md) 的表：GLM Coding Plan 国内版是 `zai-coding-cn`，DeepSeek 是 `deepseek`。

```powershell
Start-Process wsl -ArgumentList "-d $D --cd ~ --exec bash -lic `"pi auth login zai-coding-cn --api-key; read -p done`""
Start-Process wsl -ArgumentList "-d $D --cd ~ --exec bash -lic `"pi auth login deepseek --api-key; read -p done`""
```

用户说好了以后检查，每家都应显示 ready：

```powershell
wsl -d $D --cd ~ --exec bash -lc 'pi auth check --provider zai-coding-cn; pi auth check --provider deepseek'
```

agent 不要读取、打印或代填 key。

## 第 5 步：生成 Route 并验证

`--accounts` 写厂商 id，用逗号分隔：

```powershell
wsl -d $D --cd ~/orca-workflow --exec bash -lc 'node skills/flow/flowctl.mjs setup routes --accounts glm,deepseek --write'
```

默认由 GLM 实现、DeepSeek 审查。用户想让 GLM 负责讨论和审查、DeepSeek 负责写代码时，再运行：

```powershell
wsl -d $D --cd ~/orca-workflow --exec bash -lc 'node skills/flow/flowctl.mjs routes set implement pi deepseek/deepseek-v4-pro high'
wsl -d $D --cd ~/orca-workflow --exec bash -lc 'node skills/flow/flowctl.mjs routes set review pi zai-coding-cn/glm-5.4 high'
```

然后验证。doctor 不能有 `fail`，每条 Route 都要是 `ok`：

```powershell
wsl -d $D --cd ~/orca-workflow --exec bash -lc 'node skills/flow/doctor.mjs'
wsl -d $D --cd ~/orca-workflow --exec bash -lc 'node skills/flow/flowctl.mjs setup verify --smoke'
```

## 第 6 步：接入项目

项目要放在 WSL 的 home 目录里，并且至少有一个 commit。用户还没有项目时，先建一个练手：

```powershell
wsl -d $D --cd ~ --exec bash -lc 'git init -b main demo && cd demo && echo demo > README.md && git add . && git commit -m init'
```

preflight 会检查环境，并把项目登记到 Orca。通过后，Orca 的 WSL 主机下就能看到这个项目：

```powershell
wsl -d $D --cd ~/demo --exec bash -lc 'node ~/orca-workflow/skills/flow/flowctl.mjs preflight'
```

## 第 7 步：装 Flow 进度插件（可选）

插件装在 **Windows 侧**，在 Orca 右侧栏显示 WSL 里各项目的 Flow 进度。Windows 侧不需要装 orca-workflow。

```powershell
orca plugin install allanpk716/flow-orca-plugin --json
```

第一次会返回 `approval_required` 和权限清单，这是正常的。用户明确说过要装这个插件，就执行返回里 `error.data.command` 的完整命令；没说过就先把权限清单给用户看。细节见[插件安装指南](https://github.com/allanpk716/flow-orca-plugin/blob/main/docs/INSTALL.md)。

## 装好之后怎么用

告诉用户：

1. 在 Orca 里打开 WSL 主机下的项目，新建一个 **Pi** 会话。
2. 输入 `/skill:flow <需求>`。Flow 会自己开 Coordinator 和 Design session 的标签页。
3. 到 Design session 标签页里讨论并确认拆票，之后实现和审查会自动进行。
4. 完成后输入 `/skill:flow merge <编号>` 合并。`/skill:flow status` 随时看进度。

## 出问题时

| 症状 | 处理 |
|---|---|
| 反复出现 429 或「已达到速率限制」 | 同一个 key 的并发太高。运行 `routes set max_workers 1`，或把部分 Stage 换到另一家厂商；停住的会话里输入「继续」 |
| 安装员自己因 429 中断退出 | 过一会儿在同一个会话里输入「继续」；每一步都可以重复执行 |
| 找不到 `orca` | 第 3 步还没完成，或主机没有连接 |
| Orca 显示 WSL 主机未连接 | 设置 → 远程主机，点「连接」；提示版本过旧时点「立即更新」 |
| 下载 Node 或 npm 包失败 | bootstrap 会自动换 npmmirror 重试；仍失败就检查代理 |

其他症状见 [troubleshooting.md](troubleshooting.md)。

## 可以直接粘贴的 prompt

把 `<…>` 换掉，发给 Windows 上的任意 agent：

> 请在这台 Windows 电脑上从零安装并配置 orca-workflow。先读 https://raw.githubusercontent.com/allanpk716/orca-workflow/main/docs/setup/windows.md （打不开就先 `git clone https://github.com/allanpk716/orca-workflow` 到临时目录再读），然后按里面的步骤逐步执行，每步都做检查。我的账号：<GLM Coding Plan 国内版、DeepSeek>。分工：<GLM 负责讨论和审查，DeepSeek 写代码>。git 名字 <名字>，邮箱 <邮箱>。用文件 Tracker。项目：<没有，先建 demo>。也请安装 Flow 进度插件，我同意它的权限。能自己做的直接做；需要我操作时停下来，告诉我具体点哪里、填什么；不要让我把 API key 贴进对话。

返回：[安装与配置总览](README.md) / [项目 README](../../README.md)。
