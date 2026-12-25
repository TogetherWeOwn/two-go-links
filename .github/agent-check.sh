#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
case "${#}:${1:-}" in
  1:test) node --test test/worker.test.ts test/redirect-release.test.mjs ;;
  *)
    echo "usage: agent-check.sh test" >&2
    exit 64
    ;;
esac
