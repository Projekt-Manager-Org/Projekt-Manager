#!/usr/bin/env bash
#
# Scenario tests for scripts/assert-own-stack.mjs (#1377).
#
# `npm run dev:server` and `npm run dev:e2e` run from a second checkout, next
# to a running first one. They must start only when the database and storage
# addresses are published by containers of the second checkout.
#
# npm and node are real. `docker` is a stub that answers for both checkouts'
# containers; the servers behind the check are stubs that log their start.
#
# Exits 0 when every case matches; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/assert-own-stack.test.sh

set -u

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT
# CI skips the check; the others would override the sandbox's .env.
unset CI DATABASE_URL STORAGE_ENDPOINT

export CHECKOUT="$TMP_ROOT/second-checkout" STARTED="$TMP_ROOT/started"
mkdir -p "$CHECKOUT/scripts" "$CHECKOUT/e2e" "$TMP_ROOT/bin" "$TMP_ROOT/first-checkout"
cp "$REPO_ROOT/package.json" "$CHECKOUT/"
cp "$REPO_ROOT/scripts/assert-own-stack.mjs" "$CHECKOUT/scripts/" 2>/dev/null
echo 'import { appendFileSync } from "node:fs"; appendFileSync(process.env.STARTED, "recreate-db\n");' >"$CHECKOUT/e2e/recreate-db.mjs"

# First checkout on 5432/9000, second on 5442/9010 when SECOND_UP=1.
cat >"$TMP_ROOT/bin/docker" <<'STUB'
#!/usr/bin/env bash
case "$1 $*" in
  ps*service=db*) svc=db ;;
  ps*service=storage*) svc=storage ;;
  "port port first-db 5432"*) echo 127.0.0.1:5432; exit 0 ;;
  "port port first-storage 9000"*) echo 127.0.0.1:9000; exit 0 ;;
  "port port second-db 5432"*) echo 127.0.0.1:5442; exit 0 ;;
  "port port second-storage 9000"*) echo 127.0.0.1:9010; exit 0 ;;
  *) echo "unexpected: docker $*" >&2; exit 64 ;;
esac
printf 'first-%s\t%s\n' "$svc" "$(dirname "$CHECKOUT")/first-checkout"
[[ "$SECOND_UP" != 1 ]] || printf 'second-%s\t%s\n' "$svc" "$CHECKOUT"
STUB
for cmd in tsx concurrently; do
  printf '#!/usr/bin/env bash\necho %s >>"$STARTED"\n' "$cmd" >"$TMP_ROOT/bin/$cmd"
done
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
    sed 's/^/      | /' <<<"$out"
  fi
}

# run <npm script> <db port> <storage port> — sets $rc and $out. Playwright
# hands dev:e2e its environment; dev:server reads .env.
run() {
  local db="DATABASE_URL=postgresql://pm:secret-pw@localhost:$2/projekt_manager"
  local storage="STORAGE_ENDPOINT=http://localhost:$3"
  rm -f "$CHECKOUT/.env"
  : >"$STARTED"
  if [[ "$1" == dev:e2e ]]; then
    out="$(cd "$CHECKOUT" && env PATH="$TMP_ROOT/bin:$PATH" "$db" "$storage" npm run "$1" 2>&1)"
  else
    printf '%s\n' "$db" "$storage" >"$CHECKOUT/.env"
    out="$(cd "$CHECKOUT" && PATH="$TMP_ROOT/bin:$PATH" npm run "$1" 2>&1)"
  fi
  rc=$?
}

# shellcheck disable=SC2317  # called through check
started() { [[ "$rc" -eq 0 && -s "$STARTED" ]]; }
# shellcheck disable=SC2317  # called through check
refused() { [[ "$rc" -ne 0 && ! -s "$STARTED" && "$out" == *"$1"* && "$out" != *secret-pw* ]]; }

for script in dev:server dev:e2e; do
  echo "Case: npm run $script"
  export SECOND_UP=1
  run "$script" 5442 9010
  check "starts on its own stack" started
  run "$script" 5432 9010
  check "refuses the first checkout's database" refused DATABASE_URL
  run "$script" 5442 9000
  check "refuses the first checkout's storage" refused STORAGE_ENDPOINT
  SECOND_UP=0
  run "$script" 5432 9000
  check "refuses when only the first checkout's stack runs" refused DATABASE_URL
done

echo
echo "$pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
