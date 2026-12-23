#!/usr/bin/env bash
#
# Scenario tests for scripts/setup-checkout.sh (#1377).
#
# A first checkout and its git worktree are set up with no manual edits.
# `git`, `docker compose config`, Vite's config loading and the port probe
# are real; only `age-keygen` is a stub. No stack is started.
#
# Exits 0 when every case matches; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/setup-checkout.test.sh

set -u

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP_ROOT="$(mktemp -d)"
listener=""
trap '[[ -z "$listener" ]] || kill "$listener" 2>/dev/null; rm -rf "$TMP_ROOT"' EXIT

# shellcheck source=scripts/__tests__/lib/checkout-sandbox.sh
. "$REPO_ROOT/scripts/__tests__/lib/checkout-sandbox.sh"
sandbox_env "$TMP_ROOT"

FIRST="$TMP_ROOT/first-checkout"
SECOND="$TMP_ROOT/second-checkout"
make_checkout "$FIRST"
git -C "$FIRST" worktree add -q "$SECOND"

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
# What compose resolves for a checkout, as JSON, reduced by a jq filter.
compose() { (cd "$1" && docker compose config --format json 2>/dev/null) | jq -r "$2"; }

# shellcheck disable=SC2317  # called through check
all_ports_differ() {
  local a b var
  for var in "${PORT_VARS[@]}"; do
    a="$(value "$FIRST" "$var")"
    b="$(value "$SECOND" "$var")"
    [[ -n "$a" && -n "$b" && "$a" != "$b" ]] || { out="$var: first='$a' second='$b'"; return 1; }
  done
}
# shellcheck disable=SC2317  # called through check
urls_match_published_ports() {
  local db storage
  db="$(compose "$1" '.services.db.ports[] | select(.target == 5432) | .published')"
  storage="$(compose "$1" '.services.storage.ports[] | select(.target == 9000) | .published')"
  out="db=$db storage=$storage $(value "$1" DATABASE_URL) $(value "$1" STORAGE_ENDPOINT)"
  [[ "$(value "$1" DATABASE_URL)" == *"@localhost:$db/"* && "$(value "$1" STORAGE_ENDPOINT)" == "http://localhost:$storage" ]]
}
# shellcheck disable=SC2317  # called through check
differs_in_compose() {
  local a b
  a="$(compose "$FIRST" "$1")"
  b="$(compose "$SECOND" "$1")"
  out="first='$a' second='$b'"
  [[ -n "$a" && -n "$b" && "$a" != "$b" ]]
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

echo "Case: a first checkout, then its worktree; neither stack runs"
setup "$FIRST"
check "sets up the first checkout" test $? -eq 0
setup "$SECOND"
check "sets up the worktree" test $? -eq 0
check "no port is shared" all_ports_differ
check "first: URLs name the ports its stack publishes" urls_match_published_ports "$FIRST"
check "worktree: URLs name the ports its stack publishes" urls_match_published_ports "$SECOND"
check "compose projects differ" differs_in_compose .name
check "locally built images differ" differs_in_compose .services.db.image
check "writes the dev age key" test "$(value "$SECOND" BINARY_AGE_RECIPIENT)" = age1pq1stub

echo "Case: the Vite client of the worktree"
out="$(vite_server "$SECOND")"
check "serves on its own port and calls its own backend" \
  test "$out" = "$(value "$SECOND" VITE_DEV_PORT) true http://localhost:$(value "$SECOND" PORT)"

echo "Case: .env exists"
cp "$SECOND/.env" "$TMP_ROOT/before"
setup "$SECOND"
check "refuses" test $? -ne 0
check "leaves .env alone" cmp -s "$TMP_ROOT/before" "$SECOND/.env"

echo "Case: another program listens on one port of the free block"
taken="$(value "$SECOND" E2E_VITE_PORT)"
rm "$SECOND/.env"
node -e 'require("node:net").createServer().listen(+process.argv[1], "127.0.0.1", () => console.log("up"))' "$taken" >"$TMP_ROOT/listener" &
listener=$!
for _ in {1..50}; do [[ -s "$TMP_ROOT/listener" ]] && break; sleep 0.1; done
setup "$SECOND"
check "sets up the worktree" test $? -eq 0
check "skips that block" test "$(value "$SECOND" E2E_VITE_PORT)" != "$taken"

echo
echo "$pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
