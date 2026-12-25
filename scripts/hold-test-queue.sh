#!/usr/bin/env bash
#
# Takes the test queue and holds it until the process <owner-pid> ends (#1441).
# Full vitest runs and Playwright runs of all worktrees of this repository take
# turns: side by side they are hardly faster, and tests fail on timeouts.
#
# Prints `held` on stdout once it is this run's turn. Until then it waits and
# names the current holder on stderr.
#
# Started by src/test/testQueue.ts and playwright.config.ts, not by hand.
#
# Usage:
#   scripts/hold-test-queue.sh <owner-pid>
set -euo pipefail

owner_pid="${1:?usage: hold-test-queue.sh <owner-pid>}"
checkout="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

if ! command -v flock >/dev/null; then
  echo "ERROR: flock not found -- see docs/ops/local-dev.md § Prerequisites" >&2
  exit 1
fi

# The git directory is the one place all worktrees share.
queue="$(git -C "$checkout" rev-parse --path-format=absolute --git-common-dir)/test-queue.lock"

exec 9>>"$queue"
if ! flock -n 9; then
  echo "Test queue: waiting for $(cat "$queue")" >&2
  flock 9
fi
echo "$checkout (pid $owner_pid, since $(date +%H:%M))" >"$queue"
echo held

# The lock is free once no process has it open. `tail` keeps it open and ends
# with the owner, even after `kill -9`. Its own stdout, because `tail` also ends
# when the reader of a pipe goes away, and testQueue.ts stops reading.
exec tail --pid="$owner_pid" -f /dev/null >/dev/null
