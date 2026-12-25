#!/usr/bin/env bash
#
# Scenario tests for scripts/hold-test-queue.sh (#1441): runs from two
# worktrees of one repository take turns, and the end of a run, however it
# ends, frees the queue.
#
# git and flock are real; a `sleep` stands in for each test run.
#
# Exits 0 when every case holds; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/hold-test-queue.test.sh

set -u

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP_ROOT="$(cd "$(mktemp -d)" && pwd -P)"
runs=()
# shellcheck disable=SC2317  # invoked via trap
cleanup() {
  kill "${runs[@]}" 2>/dev/null
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

pass=0
fail=0
check() { # check <name> <command...>
  if "${@:2}"; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    echo "FAIL: $1" >&2
  fi
}

FIRST="$TMP_ROOT/first"
SECOND="$TMP_ROOT/second"
mkdir -p "$FIRST/scripts"
cp "$REPO_ROOT/scripts/hold-test-queue.sh" "$FIRST/scripts/"
git -C "$FIRST" init -q -b main
git -C "$FIRST" add -A
git -C "$FIRST" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm init
git -C "$FIRST" worktree add -q "$SECOND"

start_run() { # start_run <name> <checkout>: sets $run to the pid of the stand-in
  sleep 60 &
  run=$!
  runs+=("$run")
  # Like testQueue.ts, `head` stops reading after the first line.
  "$2/scripts/hold-test-queue.sh" "$run" 2>"$TMP_ROOT/$1.err" | head -n 1 >"$TMP_ROOT/$1.out" &
}
within_5s() { # retries a command until it succeeds
  local _
  for _ in {1..50}; do "$@" && return 0; sleep 0.1; done
  return 1
}
holds() { grep -qx held "$TMP_ROOT/$1.out"; }
waits_for() { grep -qF "waiting for $2 (pid $3, since " "$TMP_ROOT/$1.err"; }
not() { ! "$@"; }

start_run a "$FIRST"
a=$run
check 'a free queue is taken at once' within_5s holds a

start_run b "$SECOND"
b=$run
check 'a run in another worktree names the holder' within_5s waits_for b "$FIRST" "$a"
check '... and waits' not holds b

kill -9 "$a"
check 'a killed run frees the queue' within_5s holds b

start_run c "$FIRST"
c=$run
check 'the next run names the new holder' within_5s waits_for c "$SECOND" "$b"
kill -9 "$c"
kill "$b"
start_run d "$FIRST"
check 'a run killed while waiting does not block the queue' within_5s holds d

echo "hold-test-queue: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
