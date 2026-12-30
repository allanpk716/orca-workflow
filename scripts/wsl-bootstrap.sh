#!/usr/bin/env bash
set -euo pipefail

# 兼容旧入口：所有逻辑已迁移到 bootstrap.sh。
exec bash "$(dirname -- "$0")/bootstrap.sh" "$@"
