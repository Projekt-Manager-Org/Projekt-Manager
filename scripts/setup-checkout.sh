#!/usr/bin/env bash
#
# Writes this checkout's .env: .env.example, plus a host port block no other
# checkout uses, matching URLs, its own image tag and the dev age key (#1377).
#
# The first checkout gets the default ports, each further one the next free
# block: defaults + 10, + 20, ... A block is free when nothing listens on it
# and no other git worktree claims it in its .env.
#
# The compose project stays the directory name and is not written down, so a
# copied .env cannot address another checkout's containers.
#
# Usage:
#   scripts/setup-checkout.sh [--reuse-volumes]
#     --reuse-volumes  use the project's existing volumes: this checkout's own
#                      data, kept by `docker compose down`
set -euo pipefail

reuse_volumes=false
case "${1:-}" in
  "") ;;
  --reuse-volumes) reuse_volumes=true ;;
  *)
    echo "usage: $0 [--reuse-volumes]" >&2
    exit 2
    ;;
esac

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
ENV_FILE="$REPO_ROOT/.env"

BLOCK_STEP=10
# E2E_API_PORT starts 100 above PORT; a tenth block would run into it.
MAX_BLOCKS=10
PORT_VARS=(PORT VITE_DEV_PORT DB_HOST_PORT STORAGE_HOST_PORT STORAGE_CONSOLE_HOST_PORT E2E_API_PORT E2E_VITE_PORT)
declare -A DEFAULT_PORT=(
  [PORT]=3000
  [VITE_DEV_PORT]=5173
  [DB_HOST_PORT]=5432
  [STORAGE_HOST_PORT]=9000
  [STORAGE_CONSOLE_HOST_PORT]=9001
  [E2E_API_PORT]=3100
  [E2E_VITE_PORT]=5174
)

if [[ -e "$ENV_FILE" ]]; then
  echo "ERROR: $ENV_FILE exists — nothing changed. Remove it first to set this checkout up again." >&2
  exit 1
fi

# Ports the other worktrees claim; an unset variable means its default.
declare -A claimed=()
while read -r worktree; do
  [[ -f "$worktree/.env" ]] || continue
  for var in "${PORT_VARS[@]}"; do
    port="$(sed -n "s/^$var=\([0-9]\+\).*/\1/p" "$worktree/.env" | tail -1)"
    claimed[${port:-${DEFAULT_PORT[$var]}}]=1
  done
done < <(git -C "$REPO_ROOT" worktree list --porcelain | sed -n 's/^worktree //p')

is_listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

block_is_free() {
  local var port
  for var in "${PORT_VARS[@]}"; do
    port=$((DEFAULT_PORT[$var] + $1))
    if [[ -n "${claimed[$port]:-}" ]] || is_listening "$port"; then
      return 1
    fi
  done
}

offset=""
for ((block = 0; block < MAX_BLOCKS; block++)); do
  if block_is_free $((block * BLOCK_STEP)); then
    offset=$((block * BLOCK_STEP))
    break
  fi
done
if [[ -z "$offset" ]]; then
  echo "ERROR: no free port block — remove the .env of a worktree you no longer use." >&2
  exit 1
fi

TMP_FILE="$(mktemp "$ENV_FILE.XXXXXX")"
trap 'rm -f "$TMP_FILE"' EXIT
cat "$REPO_ROOT/.env.example" >"$TMP_FILE"

# Compose derives the project from the directory name. Two directories of
# the same name would share containers and volumes. Volumes carry no
# directory label, so leftovers without a container of this checkout may be
# another directory's data.
project="$(cd "$REPO_ROOT" && docker compose --env-file "$TMP_FILE" config --environment | sed -n 's/^COMPOSE_PROJECT_NAME=//p')"
own=false
while read -r dir; do
  [[ -n "$dir" ]] || continue
  # Compose records the path it was started from, possibly through a symlink.
  if [[ ! -d "$dir" ]]; then
    echo "ERROR: containers of the deleted checkout $dir use the compose project '$project'." >&2
    echo "Remove them: docker ps -aq --filter label=com.docker.compose.project=$project | xargs docker rm -f" >&2
    exit 1
  fi
  dir="$(cd "$dir" && pwd -P)"
  if [[ "$dir" != "$REPO_ROOT" ]]; then
    echo "ERROR: $dir already uses the compose project '$project' — rename one of the two directories." >&2
    exit 1
  fi
  own=true
done < <(docker ps -a --filter "label=com.docker.compose.project=$project" \
  --format '{{.Label "com.docker.compose.project.working_dir"}}')
volumes="$(docker volume ls -q --filter "label=com.docker.compose.project=$project")"
if [[ -n "$volumes" ]] && ! $own && ! $reuse_volumes; then
  echo "ERROR: volumes of the compose project '$project' exist, with no container of this checkout:" >&2
  echo "$volumes" | sed 's/^/  /' >&2
  echo "Another directory of the same name may own them — rename one of the two." >&2
  echo "If they hold this checkout's own data, rerun with --reuse-volumes." >&2
  exit 1
fi

# Sets a variable .env.example declares, commented out or not.
set_var() {
  grep -qE "^(# )?$1=" "$TMP_FILE" || { echo "ERROR: .env.example does not declare $1" >&2; exit 1; }
  sed -i -E "s|^(# )?$1=.*|$1=$2|" "$TMP_FILE"
}

for var in "${PORT_VARS[@]}"; do
  set_var "$var" $((DEFAULT_PORT[$var] + offset))
done
db_port=$((DEFAULT_PORT[DB_HOST_PORT] + offset))
set_var DATABASE_URL "postgresql://pm:changeme@localhost:$db_port/projekt_manager"
set_var STORAGE_ENDPOINT "http://localhost:$((DEFAULT_PORT[STORAGE_HOST_PORT] + offset))"
# Its own tag, so a local image build does not replace the first checkout's.
[[ "$offset" -eq 0 ]] || set_var APP_IMAGE_TAG "dev-$project"

ENV_FILE="$TMP_FILE" "$REPO_ROOT/scripts/binary-key/init-local-key.sh" <<<y >/dev/null

mv "$TMP_FILE" "$ENV_FILE"
trap - EXIT

echo "Wrote $ENV_FILE (compose project '$project', Postgres on port $db_port)."
echo "Next: docker compose up -d && npm run dev"
echo "The app will be at http://localhost:$((DEFAULT_PORT[VITE_DEV_PORT] + offset))"
