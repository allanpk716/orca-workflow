# Orca 插槽规划

这篇给想在 Orca 里同时保留 flow 和个人 agent 布局的用户：说明每个插槽的配置边界、flow 会使用哪些插槽，以及如何用一个不同名的个人插槽挂「Claude Code + GLM」。

## 插槽识别与配置边界

Orca 按 PATH 上的命令名识别 agent 插槽，例如 `claude`、`codex`、`pi`、`dsh`、`openclaude`、`kimi`。每个插槽的环境变量、参数和命令覆盖是全局一份，只能在 Orca 设置界面修改；同一插槽内不能按模型或 Stage 切换配置。

## flow 使用的插槽

flow 只使用 4 个 Supported agent：

| 插槽 | flow 用法 |
|---|---|
| claude | Route 可选；backend 由 Orca 设置的环境变量决定 |
| codex | Route 可选；backend 由 `~/.codex/config.toml` 决定 |
| pi | Route 可选；每条 Route 可选不同 provider/model |
| dsh | Route 可选；固定接 DeepSeek，model/effort 只在 Chat 模式生效 |

其余插槽 flow 不碰，也不能写进 Route：Orca 派活时不能给它们指定模型。可以把 `openclaude`、`kimi` 等留给个人手动使用。

## 个人插槽示例：OpenClaude 挂 Claude Code + GLM

如果想在 Orca 里保留一个日常 research 用的「Claude Code + GLM」，不要改官方 `claude` 插槽；在 PATH 上放一个名为 `openclaude` 的启动脚本。真 Pi 的命令名就是 `pi`，不要再用 `pi` 这个名字挂别的程序。

1. 建 key 文件：

   ```sh
   mkdir -p ~/.config/openclaude-glm
   "${EDITOR:-nano}" ~/.config/openclaude-glm/key   # 只写一行 key，保存退出
   chmod 600 ~/.config/openclaude-glm/key
   ```

2. 建通用启动脚本，例如 `~/.local/bin/openclaude`，替换模型映射：

   ```sh
   #!/bin/sh
   set -eu

   key_file="$HOME/.config/openclaude-glm/key"
   if [ ! -r "$key_file" ]; then
     echo "missing readable key file: $key_file" >&2
     exit 1
   fi

   export ANTHROPIC_BASE_URL="https://open.bigmodel.cn/api/anthropic"
   export ANTHROPIC_AUTH_TOKEN="$(cat "$key_file")"
   export ANTHROPIC_DEFAULT_OPUS_MODEL="glm-5.4"
   export ANTHROPIC_DEFAULT_SONNET_MODEL="glm-5.3"
   export ANTHROPIC_DEFAULT_HAIKU_MODEL="glm-5.3-flash"
   export ANTHROPIC_DEFAULT_FABLE_MODEL="glm-5.4"

   exec claude "$@"
   ```

3. 让脚本可执行，并确认新登录 shell 的 PATH 能找到它：

   ```sh
   chmod 700 ~/.local/bin/openclaude
   command -v openclaude
   ```

这个脚本不含真实 key；key 只放在权限为 600 的文件里。Orca 识别到 `openclaude` 后，可以手动开这个插槽做 research，但它不能出现在 Route table 里。

## 作者本机布局示例

| 插槽 | 用途 |
|---|---|
| claude | Anthropic 官方订阅，负责判断 |
| codex | GLM |
| pi | 真 Pi + GLM，flow 的多厂商 Route |
| openclaude | Claude Code + `glm-5.3`，个人 research |
| dsh | DeepSeek，Chat 模式 |

返回：[安装与配置总览](README.md) / [项目 README](../../README.md)。
