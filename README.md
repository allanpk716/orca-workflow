# orca-workflow

**让 AI 按「讨论 → 实现 → 审查」的流程开发，每个阶段用你指定的模型。**

你说一句需求，它先和你讨论清楚、拆成小任务，再自动写代码、自动审查，最后等你点头合并。贵的模型只用在讨论和审查，便宜的模型写代码。

它运行在 [Orca](https://www.onorca.dev/download)（一个同时管理多个 AI agent 的桌面 App）里。macOS 直接可用；Windows 需要 WSL2（Windows 自带的 Linux 环境），安装时 agent 会帮你装好。

```mermaid
flowchart LR
  A["你：提一句需求"] --> B["讨论<br/>你和 AI 定方案、拆任务"]
  B --> C["实现<br/>AI 逐个写代码"]
  C --> D["审查<br/>另一个模型检查"]
  D -->|有问题| C
  D -->|通过| E["你：确认合并"]
```

- **适合**：已经在用 Claude Code、Codex 或国产模型写代码，想省额度，又想让不同模型互相检查。
- **不适合**：只改一两行的小事，直接让 agent 改更快。

> **如果你是来安装的 AI agent**：直接读 [docs/setup/agent-install.md](docs/setup/agent-install.md) 并照做，不用先读其他文档。

## 视频教程

7 分 41 秒，讲安装、配置和第一次使用：

https://github.com/user-attachments/assets/5515b1f4-062f-4762-a8bf-f6324526e5e0

看不清或打不开，可以[下载 1080p 版](https://github.com/allanpk716/orca-workflow/releases/download/v1.6.2/orca-workflow-tutorial.mp4)（20 MB）。视频演示的是手动安装；想省事，直接用下面的方法让 agent 装。

## 安装

安装由你手上的 AI agent 完成，你只做它替不了的几步。

### 1. 先准备三样东西

1. **Orca 桌面版**：[下载](https://www.onorca.dev/download)，安装、打开并登录。
2. **至少一个模型账号**：Claude Code 订阅、Codex（ChatGPT）订阅，或 GLM、DeepSeek、Kimi、MiniMax、Qwen 等的 API key。
3. **一个能执行命令的 AI agent**：Claude Code、Codex、Cursor 等都行。它只负责安装；装好以后，要在 Orca 里用 Claude Code、Codex 或 Pi 来开发。Windows 用户用 Windows 里的 agent 就行，不用自己先装 WSL。

一个 agent 都没有，或者想自己动手，看[逐步安装清单](docs/setup/manual-install.md)。

### 2. 把这段话发给 agent

Mac 和 Windows 通用。把 `<…>` 换成你自己的：

```text
请在这台电脑上安装并配置 orca-workflow。
先完整阅读 https://raw.githubusercontent.com/allanpk716/orca-workflow/main/docs/setup/agent-install.md
（打不开就先 git clone https://github.com/allanpk716/orca-workflow 到临时目录再读），
然后按里面的步骤执行，每一步检查通过了再做下一步。

我的账号：<例：GLM Coding Plan 国内版、DeepSeek>
模型分工：<按推荐；或例：GLM 讨论和审查，DeepSeek 写代码>
git 名字和邮箱：<名字>，<邮箱>
我的项目：<项目路径；或：没有，先建一个 demo>
任务记录放在：本机文件
Flow 进度插件：安装，我同意它的权限

能自己做的直接做。需要我登录、填 key 或点界面时停下来，告诉我具体怎么做。
不要让我把 API key 贴进对话。
```

- **Pi** 是一个能接多家模型的 agent。用 API key 的账号都由它来接，agent 会帮你装。
- **任务记录放在本机文件**：不需要 GitHub 账号，但没有 PR 和 CI，也没有备份，删掉仓库记录就没了。想用 GitHub Issues 和 PR，就改成「GitHub」。

### 3. agent 会停下来请你做这些

| 什么时候 | 你要做的 |
|---|---|
| 用订阅账号 | 在浏览器里登录 Claude Code 或 Codex |
| 用 API key | 在它指定的终端窗口里粘贴 key（**不要贴进对话**） |
| Windows 第一次装 WSL | 在管理员弹窗点「是」，重启一次电脑 |
| Windows | 在 Orca 设置里添加 WSL 主机（agent 会告诉你点哪里） |

三项都通过才算装好：环境检查（doctor）没有 `fail`；每个阶段的模型都真实请求成功，显示 `ok`；你的项目通过接入检查（preflight）。

## 第一个需求

1. 在 Orca 里打开你的项目，新建一个 agent 会话（要在安装完成之后新开）。
2. 输入一个小需求，命令写法取决于你开的是哪个 agent：

   | 会话 | 输入 |
   |---|---|
   | Claude Code | `/flow 给首页加一个深色模式开关` |
   | Pi | `/skill:flow 给首页加一个深色模式开关` |
   | Codex | `$flow 给首页加一个深色模式开关` |

3. Orca 会自动打开新标签页。在 **Design session** 那一页和 AI 讨论，确认方案和任务拆分。
4. 之后的实现和审查自动进行。随时输入不带参数的 `/flow` 看进度；需要你决定时它会列出编号，回复数字就行。
5. 提示可以合并时，输入 `/flow merge <编号>`。

> 后面的文档统一写 `/flow`。在 Pi 里换成 `/skill:flow`，在 Codex 里换成 `$flow`。

## 会遇到的几个词

| 词 | 意思 |
|---|---|
| Flow | 一个需求从提出到合并的全过程 |
| Stage | Flow 里的一个阶段：讨论、实现、审查，修 bug 时还有诊断 |
| Route | 某个阶段用哪个 agent、哪个模型 |
| Tracker | 任务记录存在哪里：本机文件，或 GitHub |
| Gate | 流程停下来等你做决定的地方 |

## 更多文档

| 想做什么 | 看这里 |
|---|---|
| 查命令、换模型、限制并发、切换 Tracker、卸载 | [使用手册](docs/usage.md) |
| 安装或运行出错 | [排障表](docs/setup/troubleshooting.md) |
| 看各家账号怎么接、推荐怎么分工 | [安装参考](docs/setup/README.md) |
| 改 orca-workflow 本身 | [维护说明](docs/maintaining.md)、[词汇表](GLOSSARY.md)、[设计决定](docs/adr/) |
