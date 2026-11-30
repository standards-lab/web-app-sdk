#!/usr/bin/env bash
# The check's shell step: shellcheck over the scripts, the file tasks, and the agent area's shell
# scripts, leaving out its state.
set -euo pipefail
cd "$(dirname "$0")/../.."
mapfile -t files < <(
  find scripts mise-tasks .agent -path .agent/state -prune -o -type f \
    \( -name '*.sh' -o -path '*mise-tasks/*' \) -print | sort
)
shellcheck "${files[@]}"
