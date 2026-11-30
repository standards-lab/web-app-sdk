#!/usr/bin/env bash
# The check's test type-check: tsc over tsconfig.test.json, the tests and the agent area, against
# the build's declarations. It reads dist/, so the build runs first.
set -euo pipefail
cd "$(dirname "$0")/../.."
scripts/preflight.sh
tsc -p tsconfig.test.json
