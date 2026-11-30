#!/usr/bin/env bash
# The check's unit step: the unit tier on dist/ under node --test, the NATS adapter against the
# pinned nats-server, which NATS_SERVER names, and a pack of the build. It reads dist/, so the build
# runs first.
set -euo pipefail
cd "$(dirname "$0")/../.."
scripts/preflight.sh nats
NATS_SERVER=$(mise which nats-server) node --test 'test/unit/*.test.ts'
