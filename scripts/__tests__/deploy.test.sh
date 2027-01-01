#!/usr/bin/env bash
#
# Scenario tests for scripts/deploy.sh: AC-31, AC-47, AC-48, AC-51, AC-231,
# AC-771; AC-50 in part.
#
# The real deploy.sh and smoke-app-health.sh run in a throwaway clone with
# two commits. `docker`, `age` and `sleep` are PATH stubs: docker logs every
# call with the image tag it ran under and fails the calls matching $FAIL; a
# health probe runs its real JavaScript against a canned HTTP status. The CI
# gate, the host-pin check and the HTTPS probe have tests of their own and
# are stubs here, so the cases run without a stack or a network.
#
# Exits 0 when every case matches; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/deploy.test.sh

set -u

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

TMP="$(mktemp -d)"
# shellcheck disable=SC2317  # invoked via `trap cleanup EXIT`
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid
export GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid

ORIGIN="$TMP/origin"
REPO="$TMP/repo"
CALLS="$TMP/calls"
# The Caddyfile as the running container sees it, and the one Caddy loaded.
export MOUNTED="$TMP/mounted" LOADED="$TMP/loaded"
BASELINE=src/server/db/migrations/0000_baseline.sql
export CALLS

mkdir -p "$ORIGIN"/{scripts/ops,scripts/lib,src/server/db/migrations} "$TMP/bin"
cp "$REPO_ROOT"/scripts/{deploy,smoke-app-health}.sh "$ORIGIN/scripts/"
cp "$REPO_ROOT/scripts/lib/deploy-compose.sh" "$ORIGIN/scripts/lib/"
for s in ops/deploy-ci-gate ops/docker-converge smoke-caddy-health; do
  cat >"$ORIGIN/scripts/$s.sh" <<'STUB'
#!/usr/bin/env bash
call="$(basename "$0") $*"
echo "$call" >>"$CALLS"
if [[ -n "${FAIL:-}" && "$call" =~ $FAIL ]]; then
  echo "stub refused: $call" >&2
  exit 1
fi
STUB
done
chmod +x "$ORIGIN"/scripts/*.sh "$ORIGIN"/scripts/ops/*.sh
echo 'SELECT 1;' >"$ORIGIN/$BASELINE"
printf 'DOMAIN=\nSTORAGE_REGION=\n# OPTIONAL=1\n' >"$ORIGIN/.env.production.example"
printf 'POSTGRES_PASSWORD\nSTORAGE_SECRET_KEY\n' >"$ORIGIN/secrets.manifest.txt"
printf '.env\nsecrets.env.age\n' >"$ORIGIN/.gitignore"
echo earlier | tee "$MOUNTED" >"$ORIGIN/Caddyfile"
git -C "$ORIGIN" init -q -b main
git -C "$ORIGIN" add -A
git -C "$ORIGIN" commit -qm earlier
EARLIER="$(git -C "$ORIGIN" rev-parse HEAD)"
# Cloned before the latest commit exists: the deploy has to fetch it.
git clone -q "$ORIGIN" "$REPO"
echo latest >"$ORIGIN/Caddyfile"
git -C "$ORIGIN" commit -qam latest
LATEST="$(git -C "$ORIGIN" rev-parse HEAD)"
echo encrypted >"$REPO/secrets.env.age"

cat >"$TMP/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "[${APP_IMAGE_TAG:-no tag}] docker $*" >>"$CALLS"
if [[ -n "${FAIL:-}" && "$*" =~ $FAIL ]]; then
  echo "stub refused: docker $*" >&2
  exit 1
fi
case "$*" in
  'compose ps '*) echo db ;;
  *__drizzle_migrations*) echo "$LEDGER" ;;
  # git replaces the file, the container's bind mount keeps the old one.
  *'caddy reload --config - '*) cat >"$LOADED" ;;
  *'caddy reload '*) cp "$MOUNTED" "$LOADED" ;;
  *' node -e '*)
    exec node -e "globalThis.fetch = async (url) => ({
      ok: $HEALTH === 200 && url.endsWith(':3000/api/health'),
      status: $HEALTH, text: async () => 'storage: fail' });
      ${*: -1}"
    ;;
esac
STUB
cat >"$TMP/bin/age" <<'STUB'
#!/usr/bin/env bash
echo 'Enter passphrase:' >&2
printf '%b' "$SECRETS"
STUB
printf '#!/usr/bin/env bash\n' >"$TMP/bin/sleep"
chmod +x "$TMP"/bin/*

HASH="$(sha256sum "$ORIGIN/$BASELINE" | cut -d' ' -f1)"
ENV_ALL=$'DOMAIN=x\nSTORAGE_REGION=x'
SECRETS_ALL='POSTGRES_PASSWORD=x\nSTORAGE_SECRET_KEY=x\n'

# deploy [ref], after setting any of these for the one case.
reset() {
  FAIL='' HEALTH=200 LEDGER="$HASH" DOTENV="$ENV_ALL" SECRETS="$SECRETS_ALL"
}
deploy() {
  : >"$CALLS"
  git -C "$REPO" checkout -q main
  echo "$DOTENV" >"$REPO/.env"
  # `env -u`: a secret of the caller's shell would pass for a declared one.
  OUT="$(env -u POSTGRES_PASSWORD -u STORAGE_SECRET_KEY -u DEPLOY_REEXEC \
    FAIL="$FAIL" HEALTH="$HEALTH" LEDGER="$LEDGER" SECRETS="$SECRETS" \
    DEPLOY_REPO_DIR="$REPO" PATH="$TMP/bin:$PATH" \
    bash "$REPO/scripts/deploy.sh" "$@" 2>&1 </dev/null)"
  RC=$?
  reset
}

PASS=0
FAILED=0
check() {
  local desc="$1"
  shift
  if "$@"; then
    echo "  PASS — $desc"
    PASS=$((PASS + 1))
  else
    echo "  FAIL — $desc"
    { echo "exit $RC"; tail -n 15 <<<"$OUT"; } | sed 's/^/    | /'
    FAILED=$((FAILED + 1))
  fi
}
called() { grep -qE -- "$1" "$CALLS"; }
said() { grep -qE -- "$1" <<<"$OUT"; }
not() { ! "$@"; }
# The line of the first call matching $1 is above that of the first matching $2.
before() {
  local a b
  a="$(grep -nEm1 -- "$1" "$CALLS" | cut -d: -f1)"
  b="$(grep -nEm1 -- "$2" "$CALLS" | cut -d: -f1)"
  [[ -n "$a" && -n "$b" && "$a" -lt "$b" ]]
}
only_tag() { # every compose call ran under this commit's tag
  called 'docker compose' && ! grep 'docker compose' "$CALLS" | grep -qvF "[sha-$1]"
}
UP='docker compose --profile backup up -d'
# The calls that change no container. `run` without --no-deps would replace
# the services the app depends on.
HARMLESS='docker compose (--profile backup )?(ps|exec|pull|build|run --rm --no-deps) '
untouched() { ! grep ' docker ' "$CALLS" | grep -qvE "$HARMLESS"; }
keeps_volumes() { ! called 'volume| -v( |$)'; }
refused() { # $1: what the operator must read; the running version stays
  check "fails" test "$RC" -ne 0
  check "names the reason" said "$1"
  check "touches no container" untouched
}

reset

echo "Case: AC-31, AC-51 the latest commit of main"
deploy
check "exits 0" test "$RC" -eq 0
check "starts the containers, the backup service too" called "$UP"
check "keeps the volumes (AC-50)" keeps_volumes
check "every compose call is pinned to the commit" only_tag "$LATEST"
check "pulls the images before starting" before 'pull .*app backup db' "$UP"
check "checks the configuration before starting" before 'deploy-preflight-cli' "$UP"
check "checks app health, then HTTPS" before ' node -e ' '^smoke-caddy-health'
check "names the secrets file right before age asks (manual-deploy.md § Deploy)" \
  grep -qPzo 'Unlocking secrets\.env\.age [^\n]*\nEnter passphrase:' <<<"$OUT"

echo "Case: AC-47 an earlier commit whose image is still on the host"
deploy "$EARLIER"
check "exits 0" test "$RC" -eq 0
check "starts the containers" called "$UP"
check "every compose call is pinned to that commit" only_tag "$EARLIER"
check "fetches no image the host has" called 'pull --policy missing '

echo "Case: AC-771 an image is unavailable"
FAIL='compose .*pull'
deploy
refused 'stub refused: docker compose .*pull'

echo "Case: AC-231 the configuration check fails"
FAIL='deploy-preflight-cli'
deploy
refused 'stub refused: .*deploy-preflight-cli'

echo "Case: AC-231 .env lacks two declared keys"
DOTENV='OTHER=x'
deploy
refused '- DOMAIN'
check "names the second key" said '- STORAGE_REGION'

echo "Case: .env sets keys the example does not name (manual-deploy.md § Deploy)"
DOTENV="$ENV_ALL"$'\nOPTIONAL=2\nSTRAY=hidden\nPOSTGRES_PASSWORD=hidden'
deploy
check "deploys anyway" test "$RC" -eq 0
check "names a stray key" said '- STRAY$'
check "names a secret kept in .env" said '- POSTGRES_PASSWORD$'
check "accepts an optional key" not said 'OPTIONAL'
check "prints no value" not said 'hidden'

echo "Case: AC-231 the secrets lack two declared keys"
SECRETS='OTHER=x\n'
deploy
refused '- POSTGRES_PASSWORD'
check "names the second key" said '- STORAGE_SECRET_KEY'

echo "Case: the database was created from another baseline (recover-from-schema-change.md)"
LEDGER=0000
deploy
refused 'baseline schema mismatch'

echo "Case: the Docker host differs from the pins (manual-deploy.md § Failure modes)"
FAIL='^docker-converge'
deploy
refused 'Docker host does not match'

echo "Case: AC-48 database or object storage unhealthy after the start"
HEALTH=503
deploy
check "fails" test "$RC" -ne 0
check "reports the app's answer" said 'HTTP 503 storage: fail'
check "reports the failure" said 'ERROR: /api/health did not return 200'

echo "Case: the commit changes the Caddyfile (manual-deploy.md § Deploy)"
echo earlier >"$LOADED"
deploy
check "exits 0" test "$RC" -eq 0
check "Caddy runs the file of the commit" grep -qx latest "$LOADED"

echo "Case: Caddy refuses the Caddyfile (manual-deploy.md § Deploy)"
FAIL='caddy reload'
deploy
check "fails" test "$RC" -ne 0
check "names the reason" said 'stub refused: .*caddy reload'

echo "Case: AC-48 HTTPS through the reverse proxy unhealthy after the start"
FAIL='^smoke-caddy-health'
deploy
check "fails" test "$RC" -ne 0
check "reports the failure" said 'stub refused: smoke-caddy-health'

echo
echo "Result: $PASS passed, $FAILED failed"
[[ $FAILED -eq 0 ]]
