#!/usr/bin/env bash
#
# Scenario tests for how the dev and e2e servers start (#1441):
# scripts/dev.sh and scripts/assert-dev-stack.mjs, through the npm scripts.
#
# A main checkout and two worktrees share the main checkout's stack. One
# worktree at a time runs a dev server, on a new database; a server never
# starts on another checkout's data.
#
# npm, node, git, flock and setup-checkout.sh are real. `docker` is a stub
# that answers for the containers; the servers and recreate-db.mjs are stubs
# that log their start.
#
# Exits 0 when every case matches; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/dev-server.test.sh

set -u

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP_ROOT="$(cd "$(mktemp -d)" && pwd -P)"
servers=()
# shellcheck disable=SC2317  # invoked via trap
cleanup() {
  kill -9 "${servers[@]}" 2>/dev/null
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

# shellcheck source=scripts/__tests__/lib/checkout-sandbox.sh
. "$REPO_ROOT/scripts/__tests__/lib/checkout-sandbox.sh"
sandbox_env "$TMP_ROOT"
unset CI # skips the stack check

MAIN="$TMP_ROOT/main" A="$TMP_ROOT/a" B="$TMP_ROOT/b"
export LOG="$TMP_ROOT/log" STACK_OF="$MAIN"
make_checkout "$MAIN"
echo 'require("node:fs").appendFileSync(process.env.LOG, `recreate ${new URL(process.env.DATABASE_URL).pathname} ${process.env.PORT}\n`);' \
  >"$MAIN/scripts/recreate-db.cjs"
echo 'import "./recreate-db.cjs";' >"$MAIN/scripts/recreate-db.mjs"
git -C "$MAIN" add -A
git -C "$MAIN" commit -qm stubs
git -C "$MAIN" worktree add -q "$A"
git -C "$MAIN" worktree add -q "$B"

# The stack on the default ports, started from $STACK_OF; empty: not running.
cat >"$TMP_ROOT/bin/docker" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  ps*service=db*) [[ -z "$STACK_OF" ]] || printf 'db\t%s\n' "$STACK_OF" ;;
  ps*service=storage*) [[ -z "$STACK_OF" ]] || printf 'storage\t%s\n' "$STACK_OF" ;;
  "port db 5432"*) echo 127.0.0.1:5432 ;;
  "port storage 9000"*) echo 127.0.0.1:9000 ;;
  *) echo "unexpected: docker $*" >&2; exit 64 ;;
esac
STUB
printf '#!/usr/bin/env bash\necho "servers $$ ${STORAGE_KEY_PREFIX:-}" >>"$LOG"\nexec sleep 60\n' >"$TMP_ROOT/bin/concurrently"
printf '#!/usr/bin/env bash\necho tsx >>"$LOG"\n' >"$TMP_ROOT/bin/tsx"
chmod +x "$TMP_ROOT/bin/"*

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
    sed 's/^/      | /' "$TMP_ROOT/out" "$LOG"
  fi
}

# start <checkout> [<npm script>] — returns once the servers run, setting
# $pid, or once npm has given up.
start() {
  : >"$LOG"
  pid=""
  (cd "$1" && exec npm run "${2:-dev}" >"$TMP_ROOT/out" 2>&1) &
  local npm=$! _
  servers+=("$npm")
  for _ in {1..100}; do
    pid="$(sed -n 's/^servers \([0-9]*\).*/\1/p' "$LOG")"
    [[ -z "$pid" ]] || { servers+=("$pid"); return; }
    kill -0 "$npm" 2>/dev/null || return
    sleep 0.1
  done
}
# shellcheck disable=SC2317  # called through check
started() { [[ -n "$pid" ]]; }
# shellcheck disable=SC2317  # called through check
refused() { [[ ! -s "$LOG" ]] && grep -qF -- "$1" "$TMP_ROOT/out"; }
# shellcheck disable=SC2317  # called through check
logged() { grep -qxE -- "$1" "$LOG"; }
stop() { kill "$@"; servers=(); }

for checkout in "$MAIN" "$A" "$B"; do
  bash "$checkout/scripts/setup-checkout.sh" >/dev/null 2>&1 </dev/null
done

echo "Case: npm run dev, main checkout and two worktrees"
start "$MAIN"
main_pid=$pid
check "main checkout: starts" started
check "... and keeps its database" test "$(grep -c recreate "$LOG")" -eq 0
PORT=5183 start "$A" # as a preview tool exports it
a_pid=$pid
check "worktree: starts next to it" started
check "... after recreating the worktree database, on the port in .env" test "$(head -1 "$LOG")" = "recreate /projekt_manager_worktree 3010"
check "... with files the integration suite removes after its end" logged "servers $a_pid test-$a_pid/"
check "... and marks them for it" test -e "${TMPDIR:-/tmp}/projekt-manager-storage-prefix-$a_pid"
start "$B"
check "second worktree: refuses and names the holder" refused "$A"
check "... and the command to stop it" refused "kill $a_pid"

echo "Case: the slot is free again"
# shellcheck disable=SC2046  # the command as printed
eval "$(grep -oE "kill [0-9]+" "$TMP_ROOT/out")"
start "$B"
check "at once after the printed command" started
kill -9 "$pid"
start "$A"
check "at once after kill -9" started
stop "$pid" "$main_pid"

echo "Case: a worktree starts only its own part"
start "$A" dev:server
check "dev:server alone refuses: it would bypass the slot" refused "npm run dev"
cp "$A/.env" "$TMP_ROOT/worktree.env"
cp "$MAIN/.env" "$A/.env"
start "$A"
check "refuses with the main checkout's .env" refused setup-checkout.sh
cp "$TMP_ROOT/worktree.env" "$A/.env"
cp "$MAIN/.env" "$TMP_ROOT/main.env"
cp "$A/.env" "$MAIN/.env"
start "$MAIN" dev:server
check "the main checkout refuses with a worktree's .env" refused setup-checkout.sh
cp "$TMP_ROOT/main.env" "$MAIN/.env"

echo "Case: the stack"
STACK_OF="$A" start "$A"
check "refuses one started from a worktree" refused "$MAIN"
STACK_OF="" start "$MAIN" dev:server
check "refuses when none runs" refused "docker compose up -d"
sed -i 's/@localhost:5432/@localhost:5442/' "$A/.env"
start "$A"
check "refuses a database on another port, without its password" \
  eval 'refused "localhost:5442" && ! grep -q changeme "$TMP_ROOT/out"'
cp "$TMP_ROOT/worktree.env" "$A/.env"

echo "Case: npm run dev:e2e, as Playwright starts it"
export DATABASE_URL=postgresql://pm:changeme@localhost:5432/projekt_manager_e2e STORAGE_ENDPOINT=http://localhost:9000
start "$A" dev:e2e
check "starts in a worktree on the main checkout's stack" started
check "... after recreating the e2e database" test "$(head -1 "$LOG")" = "recreate /projekt_manager_e2e undefined"
stop "$pid"
STACK_OF="$B" start "$A" dev:e2e
check "refuses another stack" refused DATABASE_URL

echo
echo "$pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
