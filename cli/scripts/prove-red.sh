#!/bin/bash
set -uo pipefail

if [[ "$#" -ne 1 ]]; then
  echo "usage: prove-red.sh <golden package script, e.g. golden:dryrun>" >&2
  exit 2
fi
script="$1"
suite="${script/:/-}"

out="$(bun run "$script" --prove-red 2>&1)"
code=$?
printf '%s\n' "$out"
if [[ "$code" -eq 0 ]]; then
  echo "::error::prove-red unexpectedly exited 0"
  exit 1
fi
if ! grep -qF "prove-red OK: $suite" <<<"$out"; then
  echo "::error::prove-red failed without proving the planted mismatch"
  exit 1
fi
