#!/usr/bin/env bash
exec node "$(dirname "$0")/skills/flow/flowctl.mjs" uninstall "$@"
