#!/usr/bin/env bash
# The build: src/ into a fresh dist/. tsc emits each module's .js and .d.ts, and a handwritten .d.ts,
# which tsc never emits, is copied beside them as written. It fails naming mise run install when a
# tool it needs is missing.
set -euo pipefail
cd "$(dirname "$0")/.."
scripts/preflight.sh

rm -rf dist
tsc -p .
(cd src && find . -type f -name '*.d.ts' -print0 | xargs -0 -r cp --parents -t ../dist)
