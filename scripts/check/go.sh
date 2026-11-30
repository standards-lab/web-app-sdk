#!/usr/bin/env bash
# The check's Go step: gofmt and go vet over test/server's Go module, from the module cache alone,
# failing on any file gofmt would change.
set -euo pipefail
cd "$(dirname "$0")/../.."
scripts/preflight.sh browser
if gofmt -l test/server | grep .; then
  exit 1
fi
GOWORK=off GOPROXY=off go -C test/server vet ./...
