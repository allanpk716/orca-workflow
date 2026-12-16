#!/usr/bin/env bash
set -euo pipefail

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

LEGACY_SKILLS=(
  grill-feature
  grill-map
  grill-router
  find-next
  implement-spec-split
)

die() {
  echo "uninstall.sh: $*" >&2
  exit 1
}

find_mattpocock_skill() {
  local name="$1"
  local candidate
  shopt -s nullglob
  for candidate in "$PLUGIN_INSTALL_PATH"/skills/*/"$name"; do
    if [[ -d "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

if [[ $# -gt 1 ]]; then
  die "usage: uninstall.sh [--legacy]"
fi
if [[ $# -eq 1 && "$1" != "--legacy" ]]; then
  die "unknown option: $1"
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

remove_owned_symlink() {
  local target="$1"
  local source="$2"

  if [[ ! -e "$target" && ! -L "$target" ]]; then
    echo "skip (missing): $target"
    return 0
  fi
  if [[ ! -L "$target" ]]; then
    echo "skip (not a symlink): $target"
    return 0
  fi
  if [[ "$(readlink "$target")" != "$source" ]]; then
    echo "skip (not owned): $target"
    return 0
  fi

  rm "$target"
  echo "remove: $target"
}

remove_legacy_symlink() {
  local target="$1"

  if [[ ! -e "$target" && ! -L "$target" ]]; then
    echo "skip (missing): $target"
    return 0
  fi
  if [[ ! -L "$target" ]]; then
    echo "skip (real directory/file): $target"
    return 0
  fi

  rm "$target"
  echo "remove legacy: $target"
}

remove_owned_symlink "$CLAUDE_SKILLS/flow" "$FLOW_SOURCE"
remove_owned_symlink "$AGENTS_SKILLS/flow" "$FLOW_SOURCE"

MP_CACHE="$(dirname "$(dirname "$PLUGIN_INSTALL_PATH")")"  # any plugin version counts
for skill in "${MATTPCCOCK_SKILLS[@]}"; do
  current="$(readlink "$AGENTS_SKILLS/$skill" 2>/dev/null || true)"
  [[ "$current" == "$MP_CACHE"/* ]] || current="$(find_mattpocock_skill "$skill" || echo -)"
  remove_owned_symlink "$AGENTS_SKILLS/$skill" "$current"
done

if [[ "${1:-}" == "--legacy" ]]; then
  for skill in "${LEGACY_SKILLS[@]}"; do
    remove_legacy_symlink "$CLAUDE_SKILLS/$skill"
    remove_legacy_symlink "$AGENTS_SKILLS/$skill"
  done
fi

echo "Route table kept: $ROUTE_FILE"
