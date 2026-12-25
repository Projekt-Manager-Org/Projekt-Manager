#!/usr/bin/env bash
#
# Writes this checkout's .env: .env.example plus the dev age key (#1377).
#
# A git worktree gets its own app ports, dev database and bucket on the main
# checkout's stack, and a COMPOSE_FILE that does not exist: started from
# here, compose would recreate the containers, because the mounts differ
# (#1441). All worktrees get the same values and take turns, see scripts/dev.sh.
#
# Usage:
#   scripts/setup-checkout.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
ENV_FILE="$REPO_ROOT/.env"

if [[ -e "$ENV_FILE" ]]; then
  echo "ERROR: $ENV_FILE exists — nothing changed. Remove it first to set this checkout up again." >&2
  exit 1
fi

TMP_FILE="$(mktemp "$ENV_FILE.XXXXXX")"
trap 'rm -f "$TMP_FILE"' EXIT
cat "$REPO_ROOT/.env.example" >"$TMP_FILE"

# Sets a variable .env.example declares, commented out or not.
set_var() {
  grep -qE "^(# )?$1=" "$TMP_FILE" || { echo "ERROR: .env.example does not declare $1" >&2; exit 1; }
  sed -i -E "s|^(# )?$1=.*|$1=$2|" "$TMP_FILE"
}

port=5173
start="docker compose up -d && npm run dev"
git_dir="$(git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-dir)"
if [[ "$git_dir" != "$(git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-common-dir)" ]]; then
  port=5183
  start="npm run dev, with the stack of the main checkout running"
  set_var PORT 3010
  set_var VITE_DEV_PORT "$port"
  set_var DATABASE_URL postgresql://pm:changeme@localhost:5432/projekt_manager_worktree
  # Not the dev bucket: the main checkout's orphan prune would hide the files,
  # and sync-dev-to-vps.sh would refuse to run.
  set_var STORAGE_BUCKET projekt-manager-test
  # The name shows up in the error of every compose command.
  set_var COMPOSE_FILE run-docker-compose-in-the-main-checkout.yml
fi

ENV_FILE="$TMP_FILE" "$REPO_ROOT/scripts/binary-key/init-local-key.sh" <<<y >/dev/null

mv "$TMP_FILE" "$ENV_FILE"
trap - EXIT

echo "Wrote $ENV_FILE"
echo "Next: $start"
echo "The app will be at http://localhost:$port"
