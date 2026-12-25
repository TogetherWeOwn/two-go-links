#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
case "${#}:${1:-}" in
  1:test)
    test_files=(
      test/worker.test.ts
      test/redirect-release.test.mjs
    )
    for f in "${test_files[@]}"; do
      if [[ ! -f "$f" || ! -r "$f" ]]; then
        echo "missing test file: $f" >&2
        exit 1
      fi
    done
    node --test "${test_files[@]}"
    ;;
  *)
    echo "usage: agent-check.sh test" >&2
    exit 64
    ;;
esac
