#!/usr/bin/env bash
#
# `npm run dev`. In the main checkout it only starts the servers. All
# worktrees share one dev server slot (#1441): the first one takes it, gets a
# new database and starts; the others refuse until it ends.
#
# Usage:
#   npm run dev
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
# A tool that starts this may export its own port; it would win over .env.
unset PORT VITE_DEV_PORT
servers=(concurrently -k -n "server,client" -c "blue,green" npm:dev:server npm:dev:client)

git_dir="$(git rev-parse --path-format=absolute --git-dir)"
shared_git_dir="$(git rev-parse --path-format=absolute --git-common-dir)"
[[ "$git_dir" != "$shared_git_dir" ]] || exec "${servers[@]}"

if ! command -v flock >/dev/null; then
  echo "ERROR: flock not found -- see docs/ops/local-dev.md § Prerequisites" >&2
  exit 1
fi

slot="$shared_git_dir/worktree-dev-server.lock"
exec 9>>"$slot"
# A server that has just ended still holds the slot for up to a second.
if ! flock -w 2 9; then
  read -r pid since checkout <"$slot"
  echo "Refusing to start: the worktree dev server runs in $checkout since $since" >&2
  echo "To stop it: kill $pid" >&2
  exit 1
fi
# The servers replace this shell and keep its process id.
echo "$$ $(date +%H:%M) $(pwd -P)" >"$slot"

# assert-dev-stack.mjs lets dev:server start in a worktree only with this.
export WORKTREE_DEV_SLOT=1
# The integration suite clears both once the process has ended; it finds the
# prefix through the marker file.
export STORAGE_KEY_PREFIX="test-$$/"
: >"${TMPDIR:-/tmp}/projekt-manager-storage-prefix-$$"
export TAKEOUT_STAGING_DIR="${TMPDIR:-/tmp}/projekt-manager-takeout-test-$$"
node --env-file-if-exists=.env scripts/assert-dev-stack.mjs
node --env-file-if-exists=.env scripts/recreate-db.mjs

# The slot is free once no process has it open. `tail` keeps it open and ends
# with the servers, even after `kill -9`; the servers themselves do not.
tail --pid="$$" -f /dev/null >/dev/null 2>&1 &
exec "${servers[@]}" 9>&-
