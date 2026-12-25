#!/usr/bin/env bash
#
# Scenario tests for scripts/setup-checkout.sh (#1377, #1441).
#
# A main checkout and its git worktree are set up with no manual edits. The
# worktree uses the main checkout's stack, but neither its app ports nor its
# database, and cannot start a stack.
# `git`, `docker compose config` and Vite's config loading are real; only
# `age-keygen` is a stub. No stack is started.
#
# Exits 0 when every case matches; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/setup-checkout.test.sh

set -u

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

# shellcheck source=scripts/__tests__/lib/checkout-sandbox.sh
. "$REPO_ROOT/scripts/__tests__/lib/checkout-sandbox.sh"
sandbox_env "$TMP_ROOT"

MAIN="$TMP_ROOT/main-checkout"
WORKTREE="$TMP_ROOT/worktree"
make_checkout "$MAIN"
git -C "$MAIN" worktree add -q "$WORKTREE"

pass=0
fail=0
out=""

check() {
  local label="$1"
  shift
  if "$@"; then
    pass=$((pass + 1))
    echo "  PASS — $label"
  else
    fail=$((fail + 1))
    echo "  FAIL — $label"
    sed 's/^/      | /' <<<"$out"
  fi
}

setup() { out="$(bash "$1/scripts/setup-checkout.sh" 2>&1 </dev/null)"; }
value() { sed -n "s/^$2=//p" "$1/.env"; }

# shellcheck disable=SC2317  # called through check
differ() {
  local a b
  a="$(value "$MAIN" "$1")" b="$(value "$WORKTREE" "$1")"
  out="$1: main='$a' worktree='$b'"
  [[ -n "$a" && -n "$b" && "$a" != "$b" ]]
}
# shellcheck disable=SC2317  # called through check
names_the_stack() {
  local config db storage
  config="$(cd "$MAIN" && docker compose config --format json 2>/dev/null)"
  db="$(jq -r '.services.db.ports[] | select(.target == 5432) | .published' <<<"$config")"
  storage="$(jq -r '.services.storage.ports[] | select(.target == 9000) | .published' <<<"$config")"
  out="db=$db storage=$storage $(value "$1" DATABASE_URL) $(value "$1" STORAGE_ENDPOINT)"
  [[ "$(value "$1" DATABASE_URL)" == *"@localhost:$db/"* && "$(value "$1" STORAGE_ENDPOINT)" == "http://localhost:$storage" ]]
}
# The dev server Vite resolves in a checkout: "<port> <strictPort> <proxy target>".
# PORT in the environment is Vite's own port where a preview tool starts it
# (.claude/launch.json), not the backend's.
vite_server() {
  [[ -e "$1/node_modules" ]] || ln -s "$(node -p 'require("node:path").resolve(require.resolve("vite/package.json"), "../..")' 2>/dev/null)" "$1/node_modules"
  (cd "$1" && PORT=5173 node --input-type=module -e '
    import { loadConfigFromFile } from "vite";
    const { config } = await loadConfigFromFile({ command: "serve", mode: "development" }, "vite.config.ts");
    const { port, strictPort, proxy } = config.server;
    console.log(port, strictPort, proxy["/api"]);
  ' 2>&1)
}

cd "$REPO_ROOT" || exit 1

echo "Case: the main checkout, then its worktree"
setup "$MAIN"
check "sets up the main checkout" test $? -eq 0
setup "$WORKTREE"
check "sets up the worktree" test $? -eq 0
check "main: URLs name the ports the stack publishes" names_the_stack "$MAIN"
check "worktree: URLs name the same stack" names_the_stack "$WORKTREE"
for var in PORT DATABASE_URL STORAGE_BUCKET; do
  check "worktree: its own $var" differ "$var"
done
check "writes the dev age key" test "$(value "$WORKTREE" BINARY_AGE_RECIPIENT)" = age1pq1stub

echo "Case: docker compose in the worktree"
out="$(cd "$WORKTREE" && docker compose config 2>&1)"
check "refuses" test $? -ne 0
check "points to the main checkout" test -n "$(grep in-the-main-checkout.yml <<<"$out")"

echo "Case: the Vite client of the worktree"
out="$(vite_server "$WORKTREE")"
check "serves on its own port and calls its own backend" \
  test "$out" = "$(value "$WORKTREE" VITE_DEV_PORT) true http://localhost:$(value "$WORKTREE" PORT)"

echo "Case: .env exists"
cp "$WORKTREE/.env" "$TMP_ROOT/before"
setup "$WORKTREE"
check "refuses" test $? -ne 0
check "leaves .env alone" cmp -s "$TMP_ROOT/before" "$WORKTREE/.env"

echo
echo "$pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
