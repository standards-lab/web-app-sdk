#!/usr/bin/env bash
# The check's workflows step: actionlint over the GitHub Actions workflows, which shellchecks each
# run: block with the pinned shellcheck.
set -euo pipefail
cd "$(dirname "$0")/../.."
actionlint
