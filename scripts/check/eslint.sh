#!/usr/bin/env bash
# The check's ESLint step: the lint eslint.config.js defines, over the code.
set -euo pipefail
cd "$(dirname "$0")/../.."
scripts/preflight.sh
pnpm exec eslint .
