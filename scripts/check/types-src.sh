#!/usr/bin/env bash
# The check's source type-check: tsc over tsconfig.json, the sources, with no emit.
set -euo pipefail
cd "$(dirname "$0")/../.."
scripts/preflight.sh
tsc --noEmit -p .
