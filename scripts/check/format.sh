#!/usr/bin/env bash
# The check's format step: Prettier's check of the code and the JSON, the scope .prettierignore
# sets.
set -euo pipefail
cd "$(dirname "$0")/../.."
scripts/preflight.sh
pnpm exec prettier --check .
