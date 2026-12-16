#!/usr/bin/env bash
#
# Scenario tests for scripts/lib/storage-emulator-images.sh.
#
# The real overlay must yield both digest-pinned images, since every launcher
# and the orphan cleaner's B2 guard read them there. A staged overlay whose
# pin lost its digest, or whose service is gone, must fail the sourcing
# script instead of handing it an empty or tag-only image.
#
# Exits 0 when every case matches; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/storage-emulator-images.test.sh

set -u

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$REPO_ROOT/scripts/lib/storage-emulator-images.sh"
OVERLAY="docker-compose.storage-emulator.yml"

TMP_DIRS=()
# shellcheck disable=SC2317  # invoked via `trap cleanup EXIT`
cleanup() {
  local d
  for d in "${TMP_DIRS[@]:-}"; do
    [[ -n "${d:-}" && -d "$d" ]] && rm -rf "$d"
  done
}
trap cleanup EXIT

# A copy of the real overlay with $1 applied as a sed expression.
stage() {
  local d
  d="$(mktemp -d)"
  TMP_DIRS+=("$d")
  sed -e "$1" "$REPO_ROOT/$OVERLAY" >"$d/$OVERLAY"
  echo "$d"
}

# Sources the lib under `set -e`, as every caller does, and prints both images.
resolve() {
  bash -c 'set -euo pipefail; . "$1" "$2"; echo "$STORAGE_EMULATOR_IMAGE $STORAGE_EMULATOR_MC_IMAGE"' _ "$LIB" "$1" 2>/dev/null
}

pass=0
fail=0

check() {
  local label="$1" ok="$2"
  if [[ "$ok" == 1 ]]; then
    pass=$((pass + 1))
    echo "  PASS — $label"
  else
    fail=$((fail + 1))
    echo "  FAIL — $label"
  fi
}

out="$(resolve "$REPO_ROOT")"
read -r server client <<<"$out"
[[ "$server" == *@sha256:* && "$client" == *@sha256:* && "$server" != "$client" ]] && ok=1 || ok=0
check "real overlay yields two distinct digest-pinned images" "$ok"

dir="$(stage 's/@sha256:[0-9a-f]*//')"
resolve "$dir" >/dev/null && ok=0 || ok=1
check "a pin without digest fails the caller" "$ok"

dir="$(stage 's/^  storage-init:/  provisioner:/')"
resolve "$dir" >/dev/null && ok=0 || ok=1
check "a missing service fails the caller" "$ok"

echo "$pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
