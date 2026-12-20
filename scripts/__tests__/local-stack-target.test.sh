#!/usr/bin/env bash
#
# Scenario tests for the stack that sync-dev-to-vps.sh, sync-vps-to-dev.sh
# and clean-bucket-orphans.sh act on (#1359).
#
# Each script runs to its end from a second checkout, next to a running
# first checkout (`projekt-manager`). It must touch only the second
# checkout's containers and bucket, refuse when they are missing, and on the
# VPS address only `projekt-manager`.
#
# `docker compose config` is real, so the project and bucket are the ones
# compose resolves from the checkout's `.env`. Everything else that reaches
# a container, the VPS or a bucket is a PATH stub that logs its call.
#
# Exits 0 when every case matches; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/local-stack-target.test.sh

set -u

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BASELINE="src/server/db/migrations/0000_baseline.sql"
BASELINE_HASH="$(sha256sum "$REPO_ROOT/$BASELINE" | awk '{print $1}')"
RECIPIENT="age1pq1$(printf 'q%.0s' {1..1952})"
REAL_DOCKER="$(command -v docker)"
SCRIPTS=(sync-dev-to-vps.sh sync-vps-to-dev.sh clean-bucket-orphans.sh)
export BASELINE_HASH RECIPIENT REAL_DOCKER
# Either would override the sandbox's .env.
unset COMPOSE_PROJECT_NAME STORAGE_BUCKET

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

# stage [<.env line>...] — prints a sandbox dir holding `bin/` and the
# checkout `second-checkout/`. STORAGE_ENDPOINT stays at the first
# checkout's port, while the stub publishes the second's emulator on 9002.
stage() {
  local d
  d="$(mktemp -d -p "$TMP_ROOT")"
  mkdir -p "$d/bin" "$d/second-checkout/$(dirname "$BASELINE")"
  cp -r "$REPO_ROOT/scripts" "$REPO_ROOT"/docker-compose*.yml "$d/second-checkout/"
  cp "$REPO_ROOT/$BASELINE" "$d/second-checkout/$BASELINE"
  touch "$d/identity"
  {
    grep -vE '^(STORAGE_BUCKET|BINARY_AGE_)' "$REPO_ROOT/.env.example"
    echo "STORAGE_BUCKET=second-bucket"
    echo "BINARY_AGE_RECIPIENT=$RECIPIENT"
    echo "BINARY_AGE_IDENTITY_PATH=$d/identity"
    [[ $# -eq 0 ]] || printf '%s\n' "$@"
  } >"$d/second-checkout/.env"

  # The first checkout's containers always exist, the second's if SECOND_UP=1.
  cat >"$d/bin/docker" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  "compose config"*) exec "$REAL_DOCKER" "$@" ;;
  "compose ps --services --status running") [[ "$SECOND_UP" == 1 ]] && printf 'db\nstorage\n'; exit 0 ;;
  "compose port storage 9000") echo 127.0.0.1:9002; exit 0 ;;
esac
echo "docker $*" | tr '\n' ' ' >>"$CALLS"; echo >>"$CALLS"
if [[ "$1" == exec || "$1" == inspect ]] && [[ "$SECOND_UP" != 1 && "$*" == *"$SECOND_PROJECT-"* ]]; then
  echo "No such container" >&2
  exit 1
fi
[[ "$1 $2" == "exec -i" ]] && cat >/dev/null
case "$*" in
  *"{{.Config.Image}}"*) awk '/image: .*silo/ { print $2 }' docker-compose.storage-emulator.yml ;;
  *__drizzle_migrations*) echo "$BASELINE_HASH" ;;
  *information_schema.tables* | *"COUNT(*)"*) echo 1 ;;
  *"ls --recursive --summarize"*) echo "Total Objects: 1" ;;
  *"ls --recursive --json"*) echo '{"key":"orphan.orig"}' ;;
esac
exit 0
EOF

  cat >"$d/bin/ssh" <<'EOF'
#!/usr/bin/env bash
cmd="${!#}"
echo "ssh $cmd" >>"$CALLS"
case "$cmd" in
  "sha256sum "*) echo "$BASELINE_HASH" ;;
  *"printenv BINARY_AGE_RECIPIENT") echo "$RECIPIENT" ;;
  *__drizzle_migrations*) echo "$BASELINE_HASH" ;;
  *"COUNT(*)"* | *"printenv INVOICE_OBJECT_LOCK_DAYS") echo 1 ;;
  *TARGET_RECIPIENT*) cat >/dev/null; echo "SELECT 1;" ;;
  *"bash -s") cat >/dev/null ;;
esac
exit 0
EOF

  # A pull delivers the dump; a push delivers nothing.
  cat >"$d/bin/rsync" <<'EOF'
#!/usr/bin/env bash
if [[ "${!#}" != *:* ]]; then mkdir -p "${!#}/bucket" && touch "${!#}/db.sql"; fi
EOF

  cat >"$d/bin/python3" <<'EOF'
#!/usr/bin/env bash
[[ "$1" == -c ]] && exit 0
echo "restore-bucket $B2_ENDPOINT $B2_BUCKET" >>"$CALLS"
echo "SELECT 1;"
EOF

  cat >"$d/bin/age-keygen" <<'EOF'
#!/usr/bin/env bash
echo "$RECIPIENT"
EOF

  chmod +x "$d/bin/"*
  echo "$d"
}

# run <dir> <script> — sets $rc, $out and $calls.
run() {
  local flag=--i-know
  [[ "$2" == clean-bucket-orphans.sh ]] && flag=--apply
  export CALLS="$1/calls"
  : >"$CALLS"
  out="$(cd "$1/second-checkout" && PATH="$1/bin:$PATH" bash "scripts/$2" "$flag" 2>&1 </dev/null)"
  rc=$?
  calls="$(cat "$CALLS")"
}

pass=0
fail=0

check() {
  local label="$1"
  shift
  if "$@"; then
    pass=$((pass + 1))
    echo "  PASS — $label"
  else
    fail=$((fail + 1))
    echo "  FAIL — $label"
    cut -c1-200 <<<"$out"$'\n'"$calls" | sed 's/^/      | /'
  fi
}

# Every call of a kind names its own side's project, and there is at least one.
# shellcheck disable=SC2317  # called through check
only() {
  local kind="$1" want="$2" other="$3" lines
  lines="$(grep "^$kind " <<<"$calls")"
  grep -qF "$want" <<<"$lines" && ! grep -qF "$other" <<<"$lines"
}
# shellcheck disable=SC2317  # called through check
has() { grep -qF "$1" <<<"$calls"; }
# shellcheck disable=SC2317  # called through check
lacks() { ! grep -qF "$1" <<<"$calls"; }

# The bucket each script reaches, as its last local step names it.
declare -A BUCKET_CALL=(
  [sync-dev-to-vps.sh]="mirror --overwrite --remove src/second-bucket"
  [sync-vps-to-dev.sh]="restore-bucket http://127.0.0.1:9002 second-bucket"
  [clean-bucket-orphans.sh]="local/second-bucket/\$key"
)

# scenario <label> <project> [<.env line>...]
scenario() {
  local label="$1" script d
  export SECOND_PROJECT="$2" SECOND_UP=1
  shift 2
  for script in "${SCRIPTS[@]}"; do
    echo "Case: $script, $label"
    d="$(stage "$@")"
    run "$d" "$script"
    check "runs to its end" test "$rc" -eq 0
    check "touches only this checkout's containers" only docker "$SECOND_PROJECT-" projekt-manager
    check "touches this checkout's bucket" has "${BUCKET_CALL[$script]}"
    if [[ "$script" == sync-* ]]; then
      check "addresses only projekt-manager on the VPS" only ssh "COMPOSE_PROJECT='projekt-manager'" "$SECOND_PROJECT"
    fi
  done
}

scenario "project from the directory name" second-checkout
scenario "project from .env" pm-second COMPOSE_PROJECT_NAME=pm-second

export SECOND_PROJECT=second-checkout SECOND_UP=0
for script in "${SCRIPTS[@]}"; do
  echo "Case: $script, only the first checkout's stack runs"
  d="$(stage)"
  run "$d" "$script"
  check "refuses" test "$rc" -ne 0
  check "leaves the first checkout's containers alone" lacks "docker exec"
done

echo
echo "$pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
