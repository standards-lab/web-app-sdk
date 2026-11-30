#!/usr/bin/env bash
# The check's browser step: the browser tier on dist/ in the pinned chrome-headless-shell, which
# BROWSER_EXECUTABLE names, the uploader and the SSE adapter against test/server's Go module built
# with the pinned go. It reads dist/, so the build runs first.
set -euo pipefail
cd "$(dirname "$0")/../.."
scripts/preflight.sh browser
BROWSER_EXECUTABLE=$(mise which chrome-headless-shell) node --test 'test/browser/*.test.ts'
