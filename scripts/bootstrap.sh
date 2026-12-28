#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
用法：
  scripts/bootstrap.sh --tracker files|github [--agents pi,claude,codex] [--name 姓名] [--email 邮箱]
  scripts/bootstrap.sh --help

示例：
  bash orca-workflow/scripts/bootstrap.sh --tracker files --agents pi,claude --name "Your Name" --email "you@example.com"
USAGE
}

fail() {
  printf '错误：%s\n' "$1" >&2
  exit 1
}

usage_error() {
  printf '错误：%s\n\n' "$1" >&2
  usage >&2
  exit 2
}

tracker=
git_name=
git_email=
agents=
agents_specified=false

while [ "$#" -gt 0 ]; do
  case "$1" in
    --tracker)
      [ "$#" -ge 2 ] || usage_error "--tracker 需要一个值"
      tracker=$2
      shift 2
      ;;
    --agents)
      [ "$#" -ge 2 ] || usage_error "--agents 需要一个值"
      agents_value=$2
      if [ -z "$agents_value" ]; then
        usage_error "--agents 不能为空；可选 pi、claude、codex"
      fi
      case "$agents_value" in
        *,|,*|*,,*)
          usage_error "--agents 不能包含空值；可选 pi、claude、codex"
          ;;
      esac
      agents=
      agents_remaining=$agents_value
      while [ -n "$agents_remaining" ]; do
        case "$agents_remaining" in
          *,*)
            agent=${agents_remaining%%,*}
            agents_remaining=${agents_remaining#*,}
            ;;
          *)
            agent=$agents_remaining
            agents_remaining=
            ;;
        esac
        case "$agent" in
          pi|claude|codex) ;;
          *)
            usage_error "--agents 只支持 pi、claude、codex"
            ;;
        esac
        if [ -z "$agents" ]; then
          agents=$agent
        else
          case ",$agents," in
            *",$agent,"*) ;;
            *) agents="$agents,$agent" ;;
          esac
        fi
      done
      agents_specified=true
      shift 2
      ;;
    --name)
      [ "$#" -ge 2 ] || usage_error "--name 需要一个值"
      git_name=$2
      shift 2
      ;;
    --email)
      [ "$#" -ge 2 ] || usage_error "--email 需要一个值"
      git_email=$2
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      usage_error "未知参数：$1"
      ;;
  esac
done

if [ "$agents_specified" = false ]; then
  agents=pi
fi

if [ -n "$tracker" ] && [ "$tracker" != "files" ] && [ "$tracker" != "github" ]; then
  usage_error "--tracker 只支持 files 或 github"
fi

ORCA_WORKFLOW_WINDOWS_MOUNT=${ORCA_WORKFLOW_WINDOWS_MOUNT:-/mnt/}
ORCA_WORKFLOW_WINDOWS_MOUNT=${ORCA_WORKFLOW_WINDOWS_MOUNT%/}
if [ -z "$ORCA_WORKFLOW_WINDOWS_MOUNT" ]; then
  ORCA_WORKFLOW_WINDOWS_MOUNT=/
fi

is_windows_path() {
  if [ "${platform:-}" = macos ]; then
    return 1
  fi
  case "$1" in
    "$ORCA_WORKFLOW_WINDOWS_MOUNT"/?*|"$ORCA_WORKFLOW_WINDOWS_MOUNT")
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

agent_command() {
  case "$1" in
    pi) printf '%s\n' pi ;;
    claude) printf '%s\n' claude ;;
    codex) printf '%s\n' codex ;;
  esac
}

agent_display() {
  case "$1" in
    pi) printf '%s\n' Pi ;;
    claude) printf '%s\n' Claude ;;
    codex) printf '%s\n' Codex ;;
  esac
}

agent_package() {
  case "$1" in
    pi) printf '%s\n' @earendil-works/pi-coding-agent ;;
    claude) printf '%s\n' @anthropic-ai/claude-code ;;
    codex) printf '%s\n' @openai/codex ;;
  esac
}

agent_command_path() {
  command_name=$1
  command_path=$(command -v "$command_name" 2>/dev/null || true)
  if [ -n "$command_path" ] && is_windows_path "$command_path"; then
    command_path=
  fi
  printf '%s\n' "$command_path"
}

agent_is_selected() {
  case ",$agents," in
    *",$1,"*) return 0 ;;
    *) return 1 ;;
  esac
}

repo_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
kernel_name=$(uname -s 2>/dev/null || true)
if [ -z "$kernel_name" ]; then
  fail "无法识别操作系统；请检查 uname 后重试。"
fi

if [ "$kernel_name" = Darwin ]; then
  platform=macos
  printf '==> 检查 macOS 环境\n'
else
  platform=wsl
  printf '==> 检查 WSL 环境\n'
  if [ -z "${WSL_DISTRO_NAME:-}" ]; then
    if ! grep -qi microsoft /proc/version 2>/dev/null; then
      fail "当前不是 macOS 或 WSL 环境；本脚本只支持 macOS 和 WSL。"
    fi
  fi
fi

if [ "$(id -u)" -eq 0 ]; then
  if [ "$platform" = macos ]; then
    fail "不要用 root 运行；请使用普通 macOS 用户（不要 sudo）。"
  else
    fail "不要用 root 运行；请使用普通 Linux 用户（不要 sudo）。"
  fi
fi

if [ "$platform" = wsl ] && is_windows_path "$repo_dir"; then
  fail "仓库位于 $ORCA_WORKFLOW_WINDOWS_MOUNT 下；请把它 clone 到 WSL 的 Linux home（例如 ~），再运行本脚本。"
fi

if [ "$platform" = macos ]; then
  if ! git --version >/dev/null 2>&1; then
    fail "git 不可用；请先运行 xcode-select --install 后重试。"
  fi
  if ! command -v curl >/dev/null 2>&1; then
    fail "缺少 curl；请先在 macOS 安装 curl 后重试。"
  fi
else
  for required_command in git curl; do
    if ! command -v "$required_command" >/dev/null 2>&1; then
      fail "缺少 $required_command；请先在 WSL 里安装 git 和 curl 后重试。"
    fi
  done
fi

selected_agents_available=true
agents_remaining=$agents
while [ -n "$agents_remaining" ]; do
  case "$agents_remaining" in
    *,*)
      agent=${agents_remaining%%,*}
      agents_remaining=${agents_remaining#*,}
      ;;
    *)
      agent=$agents_remaining
      agents_remaining=
      ;;
  esac
  if [ -z "$(agent_command_path "$(agent_command "$agent")")" ]; then
    selected_agents_available=false
  fi
done

node_ok=false
node_path=$(command -v node 2>/dev/null || true)
if [ -n "$node_path" ] && ! is_windows_path "$node_path"; then
  node_version=$(node --version 2>/dev/null || true)
  node_major=${node_version#v}
  node_major=${node_major%%.*}
  if [ -n "$node_major" ] && [ "$node_major" -ge 22 ] 2>/dev/null; then
    npm_path=$(command -v npm 2>/dev/null || true)
    if [ -n "$npm_path" ] && ! is_windows_path "$npm_path"; then
      npm_global_prefix=$(npm prefix -g 2>/dev/null || true)
      if [ -n "$npm_global_prefix" ] && [ -d "$npm_global_prefix" ] && [ -w "$npm_global_prefix" ]; then
        node_ok=true
      elif [ "$selected_agents_available" = true ]; then
        node_ok=true
      fi
    fi
  fi
fi

if [ "$node_ok" = false ]; then
  printf '==> 安装 Node 22\n'
  nvm_sh=$HOME/.nvm/nvm.sh
  if [ -n "${NVM_DIR:-}" ] && [ -f "$NVM_DIR/nvm.sh" ]; then
    nvm_sh=$NVM_DIR/nvm.sh
  else
    NVM_DIR=$HOME/.nvm
    nvm_sh=$NVM_DIR/nvm.sh
  fi
  export NVM_DIR

  if [ ! -f "$nvm_sh" ]; then
    if [ "$NVM_DIR" != "$HOME/.nvm" ]; then
      NVM_DIR=$HOME/.nvm
      nvm_sh=$NVM_DIR/nvm.sh
      export NVM_DIR
    fi
    if [ ! -f "$nvm_sh" ]; then
      if [ -e "$HOME/.nvm" ]; then
        fail "~/.nvm 已存在但缺少 nvm.sh；请先手工处理该目录后重试。"
      fi
      nvm_parent=$(dirname -- "$NVM_DIR")
      mkdir -p "$nvm_parent"
      nvm_staging=$(mktemp -d "$nvm_parent/.nvm.tmp.XXXXXX")
      if ! git clone --depth 1 --branch v0.40.3 https://github.com/nvm-sh/nvm.git "$nvm_staging"; then
        fail "克隆 nvm 失败；请检查网络或代理后重试。"
      fi
      mv "$nvm_staging" "$NVM_DIR"
    fi
  fi

  nvm_source_status=0
  set +u
  # shellcheck disable=SC1090
  . "$nvm_sh" || nvm_source_status=$?
  set -euo pipefail
  if [ "$nvm_source_status" -ne 0 ]; then
    fail "加载 nvm 失败；请检查 $nvm_sh 后重试。"
  fi

  run_nvm() {
    set +eu
    nvm "$@"
    nvm_status=$?
    set -euo pipefail
    return "$nvm_status"
  }

  default_node_ok=false
  if run_nvm use default; then
    node_version=$(node --version 2>/dev/null || true)
    node_major=${node_version#v}
    node_major=${node_major%%.*}
    if [ -n "$node_major" ] && [ "$node_major" -ge 22 ] 2>/dev/null; then
      default_node_ok=true
    fi
  fi

  if [ "$default_node_ok" = false ]; then
    if ! run_nvm install 22; then
      if [ -z "${NVM_NODEJS_ORG_MIRROR:-}" ]; then
        printf '==> 使用国内镜像重试安装 Node 22\n'
        export NVM_NODEJS_ORG_MIRROR=https://npmmirror.com/mirrors/node
        if ! run_nvm install 22; then
          fail "Node 22 安装失败；请检查网络或代理后重试。"
        fi
      else
        fail "Node 22 安装失败；请检查网络或代理以及 NVM_NODEJS_ORG_MIRROR=$NVM_NODEJS_ORG_MIRROR 后重试。"
      fi
    fi
    run_nvm alias default 22
    run_nvm use 22
  fi
fi

if [ -z "${NVM_DIR:-}" ]; then
  NVM_DIR=$HOME/.nvm
  export NVM_DIR
fi

printf '==> 配置 PATH\n'
if [ "$platform" = wsl ]; then
  append_orca_path_block() {
    target=$1
    if [ ! -f "$target" ] || ! grep -Fq '# >>> orca-workflow >>>' "$target"; then
      {
        printf '\n'
        cat <<EOF
# >>> orca-workflow >>>
export NVM_DIR="\${NVM_DIR:-\$HOME/.nvm}"
if [ -s "\$NVM_DIR/nvm.sh" ]; then
  . "\$NVM_DIR/nvm.sh" || true
fi
case ":\$PATH:" in
  *":\$HOME/.orca/cli/bin:"*) ;;
  *) PATH="\$HOME/.orca/cli/bin:\$PATH" ;;
esac
case ":\$PATH:" in
  *":\$HOME/.local/bin:"*) ;;
  *) PATH="\$HOME/.local/bin:\$PATH" ;;
esac
export PATH
# <<< orca-workflow <<<
EOF
      } >> "$target"
    fi
  }

  append_orca_path_block "$HOME/.profile"
  append_orca_path_block "$HOME/.bashrc"
  if [ -f "$HOME/.bash_profile" ]; then
    append_orca_path_block "$HOME/.bash_profile"
  fi
  if [ -f "$HOME/.bash_login" ]; then
    append_orca_path_block "$HOME/.bash_login"
  fi
  export PATH="$HOME/.orca/cli/bin:$HOME/.local/bin:$PATH"
else
  macos_login_shell=${ORCA_WORKFLOW_MACOS_LOGIN_SHELL:-/bin/zsh}
  macos_orca_bin=${ORCA_WORKFLOW_MACOS_ORCA_BIN:-/Applications/Orca.app/Contents/Resources/bin}
  macos_login_shell_ok=false
  # node_ok=false 表示本次用了 nvm：agent 会装进 nvm 目录，必须写启动文件，新终端才找得到。
  if [ "$node_ok" = true ] && env -i HOME="$HOME" USER="${USER:-}" TERM=dumb PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    "$macos_login_shell" -lc '
      node_version=$(node --version 2>/dev/null || true)
      node_major=${node_version#v}
      node_major=${node_major%%.*}
      if [ -n "$node_major" ] && [ "$node_major" -ge 22 ] 2>/dev/null && command -v orca >/dev/null 2>&1; then
        exit 0
      fi
      exit 1
    ' >/dev/null 2>&1; then
    macos_login_shell_ok=true
  else
    printf '警告：无法通过登录 shell 确认 Node 和 orca；将配置 zsh 启动文件。\n' >&2
  fi

  if [ "$macos_login_shell_ok" = false ]; then
    append_orca_path_block() {
      target=$1
      if [ ! -f "$target" ] || ! grep -Fq '# >>> orca-workflow >>>' "$target"; then
        {
          printf '\n'
          cat <<EOF
# >>> orca-workflow >>>
export NVM_DIR="\${NVM_DIR:-\$HOME/.nvm}"
if [ -s "\$NVM_DIR/nvm.sh" ]; then
  . "\$NVM_DIR/nvm.sh" || true
fi
case ":\$PATH:" in
  *":\$HOME/.local/bin:"*) ;;
  *) PATH="\$HOME/.local/bin:\$PATH" ;;
esac
if [ -d "$macos_orca_bin" ]; then
  case ":\$PATH:" in
    *":$macos_orca_bin:"*) ;;
    *) PATH="\$PATH:$macos_orca_bin" ;;
  esac
fi
export PATH
# <<< orca-workflow <<<
EOF
        } >> "$target"
      fi
    }

    append_orca_path_block "$HOME/.zprofile"
    append_orca_path_block "$HOME/.zshrc"
  fi

  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) PATH="$HOME/.local/bin:$PATH" ;;
  esac
  if [ -d "$macos_orca_bin" ]; then
    case ":$PATH:" in
      *":$macos_orca_bin:"*) ;;
      *) PATH="$PATH:$macos_orca_bin" ;;
    esac
  fi
  export PATH
fi

npm_path=$(command -v npm 2>/dev/null || true)
if [ -z "$npm_path" ] || is_windows_path "$npm_path"; then
  if [ "$platform" = wsl ]; then
    fail "没有可用的 WSL 版 npm；请确认 Node 22 已激活后重试。"
  else
    fail "没有可用的 npm；请确认 Node 22 已激活后重试。"
  fi
fi

agents_remaining=$agents
while [ -n "$agents_remaining" ]; do
  case "$agents_remaining" in
    *,*)
      agent=${agents_remaining%%,*}
      agents_remaining=${agents_remaining#*,}
      ;;
    *)
      agent=$agents_remaining
      agents_remaining=
      ;;
  esac
  command_name=$(agent_command "$agent")
  display_name=$(agent_display "$agent")
  agent_path=$(agent_command_path "$command_name")
  if [ -z "$agent_path" ]; then
    printf '==> 安装 %s\n' "$display_name"
    package_name=$(agent_package "$agent")
    if ! npm install -g "$package_name"; then
      printf '==> 使用国内 npm 镜像重试安装 %s\n' "$display_name"
      npm install -g "$package_name" --registry=https://registry.npmmirror.com
    fi
    hash -r
  else
    printf '==> 检查 %s\n' "$display_name"
  fi

  agent_path=$(agent_command_path "$command_name")
  if [ -z "$agent_path" ]; then
    if [ "$agent" = pi ]; then
      fail "Pi 安装后仍不可用（当前 PATH 里可能还有 Windows 版 Pi）；请检查 PATH 后重试。"
    fi
    fail "$display_name 安装后仍不可用；请检查 PATH 后重试。"
  fi
done

if agent_is_selected pi; then
  printf '==> 配置 Pi 重试\n'
  pi_settings_dir=$HOME/.pi/agent
  pi_settings_file=$pi_settings_dir/settings.json
  node - "$pi_settings_file" <<'NODE'
const fs = require("fs");
const path = process.argv[2];
try {
  let settings = {};
  if (fs.existsSync(path)) {
    const raw = fs.readFileSync(path, "utf8");
    settings = JSON.parse(raw);
  }
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("settings.json 顶层必须是 JSON object");
  }
  const retry = (settings.retry && typeof settings.retry === "object" && !Array.isArray(settings.retry))
    ? settings.retry
    : {};
  retry.enabled = true;
  retry.maxRetries = Math.max(10, Number.isFinite(retry.maxRetries) ? retry.maxRetries : 0);
  retry.baseDelayMs = Math.max(5000, Number.isFinite(retry.baseDelayMs) ? retry.baseDelayMs : 0);
  settings.retry = retry;
  fs.mkdirSync(path.replace(/\/[^/]+$/, ""), { recursive: true });
  fs.writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
} catch (error) {
  if (error instanceof SyntaxError) {
    console.error("警告：Pi settings.json 不是有效 JSON，已跳过重试配置合并，未覆盖原文件。");
  } else {
    throw error;
  }
}
NODE
fi

printf '==> 配置 git 身份\n'
current_name=$(git config --global --get user.name 2>/dev/null || true)
current_email=$(git config --global --get user.email 2>/dev/null || true)
if [ -n "$git_name" ]; then
  if [ -n "$current_name" ]; then
    printf '保留已有 git user.name：%s\n' "$current_name"
  else
    git config --global user.name "$git_name"
  fi
fi
if [ -n "$git_email" ]; then
  if [ -n "$current_email" ]; then
    printf '保留已有 git user.email：%s\n' "$current_email"
  else
    git config --global user.email "$git_email"
  fi
fi
current_name=$(git config --global --get user.name 2>/dev/null || true)
current_email=$(git config --global --get user.email 2>/dev/null || true)
if [ -z "$current_name" ] || [ -z "$current_email" ]; then
  printf 'git 身份尚未完整设置；可用 --name 和 --email 提供后重跑。\n'
fi

printf '==> 安装 flow 技能\n'
"$repo_dir/install.sh" </dev/null

printf '==> 设置默认 Tracker\n'
if [ -n "$tracker" ]; then
  git config --global flow.tracker "$tracker"
else
  current_tracker=$(git config --global --get flow.tracker 2>/dev/null || true)
  if [ -z "$current_tracker" ]; then
    printf '未设置默认 Tracker；请用 --tracker files 或 --tracker github 重跑。\n'
  fi
fi

printf '==> 汇总\n'
final_node_path=$(command -v node)
final_node_version=$(node --version)
printf 'Node：%s（%s）\n' "$final_node_path" "$final_node_version"
agents_remaining=$agents
while [ -n "$agents_remaining" ]; do
  case "$agents_remaining" in
    *,*)
      agent=${agents_remaining%%,*}
      agents_remaining=${agents_remaining#*,}
      ;;
    *)
      agent=$agents_remaining
      agents_remaining=
      ;;
  esac
  command_name=$(agent_command "$agent")
  display_name=$(agent_display "$agent")
  final_agent_path=$(agent_command_path "$command_name")
  final_agent_version=$("$command_name" --version)
  printf '%s：%s（%s）\n' "$display_name" "$final_agent_path" "$final_agent_version"
done
final_name=$(git config --global --get user.name 2>/dev/null || true)
final_email=$(git config --global --get user.email 2>/dev/null || true)
final_tracker=$(git config --global --get flow.tracker 2>/dev/null || true)

if [ -n "$final_name" ] && [ -n "$final_email" ]; then
  printf 'git 身份：%s <%s>\n' "$final_name" "$final_email"
else
  printf 'git 身份：未完整设置\n'
fi
if [ -n "$final_tracker" ]; then
  printf 'Tracker：%s\n' "$final_tracker"
else
  printf 'Tracker：未设置\n'
fi

printf '接下来：\n'
next_step=1
if [ "$platform" = wsl ]; then
  printf '%s. 在 Orca 设置 → 远程主机 → WSL 主机 → 添加 WSL 发行版。\n' "$next_step"
  next_step=$((next_step + 1))
fi
if agent_is_selected pi; then
  printf '%s. 运行 `pi auth login <provider> --api-key` 登录 provider。\n' "$next_step"
  next_step=$((next_step + 1))
fi
if agent_is_selected claude; then
  printf '%s. 运行 `claude` 完成浏览器登录。\n' "$next_step"
  next_step=$((next_step + 1))
fi
if agent_is_selected codex; then
  printf '%s. 运行 `codex login`。\n' "$next_step"
  next_step=$((next_step + 1))
fi
printf '%s. 更多 agent 安装说明见 docs/setup/agent-install.md。\n' "$next_step"
next_step=$((next_step + 1))
if [ "$platform" = wsl ]; then
  printf '%s. WSL/Windows 说明见 docs/setup/windows.md。\n' "$next_step"
fi
