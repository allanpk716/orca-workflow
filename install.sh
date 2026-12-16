#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

SCRIPT_DIR="$(CDPATH= cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$SCRIPT_DIR"
PLUGIN_FILE="$HOME/.claude/plugins/installed_plugins.json"
FLOW_SOURCE="$REPO_ROOT/skills/flow"
CLAUDE_SKILLS="$HOME/.claude/skills"
AGENTS_SKILLS="$HOME/.agents/skills"
ROUTE_FILE="${FLOW_ROUTES_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/orca-workflow/routes}"

MATTPCCOCK_SKILLS=(
  grill-with-docs
  grilling
  domain-modeling
  to-spec
  to-tickets
  diagnosing-bugs
  implement
  tdd
  code-review
  pr
)

die() {
  echo "install.sh: $*" >&2
  exit 1
}

if [[ ! -d "$FLOW_SOURCE" ]]; then
  die "missing skill directory: $FLOW_SOURCE"
fi

if [[ ! -f "$PLUGIN_FILE" ]]; then
  die "missing Claude plugin metadata: $PLUGIN_FILE"
fi

if ! PLUGIN_INSTALL_PATH="$(
  node -e '
    const fs = require("node:fs");
    const file = process.argv[1];
    const metadata = JSON.parse(fs.readFileSync(file, "utf8"));
    const entries = metadata.plugins?.["mattpocock-skills@mattpocock"];
    const entry = Array.isArray(entries) ? entries[0] : entries;
    if (!entry?.installPath) process.exit(1);
    process.stdout.write(entry.installPath);
  ' "$PLUGIN_FILE"
)"; then
  die "cannot read installPath for mattpocock-skills@mattpocock"
fi

if [[ ! -d "$PLUGIN_INSTALL_PATH" ]]; then
  die "mattpocock plugin installPath does not exist: $PLUGIN_INSTALL_PATH"
fi

find_mattpocock_skill() {
  local name="$1"
  local candidate
  for candidate in "$PLUGIN_INSTALL_PATH"/skills/*/"$name"; do
    if [[ -d "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

install_symlink() {
  local source="$1"
  local target="$2"

  mkdir -p "$(dirname "$target")"
  if [[ -e "$target" || -L "$target" ]]; then
    if [[ ! -L "$target" ]]; then
      die "refusing to overwrite real file or directory: $target"
    fi

    local current
    current="$(readlink "$target")"
    if [[ "$current" == "$source" ]]; then
      echo "skip: $target"
      return 0
    fi

    echo "update: $target -> $source"
    ln -sfn "$source" "$target"
    return 0
  fi

  echo "create: $target -> $source"
  ln -s "$source" "$target"
}

install_symlink "$FLOW_SOURCE" "$CLAUDE_SKILLS/flow"
install_symlink "$FLOW_SOURCE" "$AGENTS_SKILLS/flow"

for skill in "${MATTPCCOCK_SKILLS[@]}"; do
  if ! source="$(find_mattpocock_skill "$skill")"; then
    die "missing mattpocock skill: $skill under $PLUGIN_INSTALL_PATH/skills/*"
  fi
  install_symlink "$source" "$AGENTS_SKILLS/$skill"
done

if [[ -e "$ROUTE_FILE" || -L "$ROUTE_FILE" ]]; then
  echo "skip: $ROUTE_FILE"
else
  route_content="$(node "$FLOW_SOURCE/flowctl.mjs" routes default)"
  mkdir -p "$(dirname -- "$ROUTE_FILE")"
  printf '%s\n' "$route_content" >"$ROUTE_FILE"
  echo "create: $ROUTE_FILE"
fi
