#!/usr/bin/env bash
#
# Scenario tests for scripts/ops/docker-bump.sh.
#
# The script runs a Docker pin bump, its merge check and its revert on the
# VPS (server-setup.md § Upgrading pinned versions, steps 2-4 and 5b/5c). A
# wrong order deploys on pins nobody converged to, accepts a bump that lost
# the Postgres volume, passes a host left on other pins, or reverts to the
# very pins it should undo.
#
# `id`, `sudo`, `git` and `docker` are PATH stubs; deploy.sh, the converge
# and the fresh-state script are stubs in a fake repo. All log every call,
# so the cases run unprivileged and never touch the host.
#
# Exits 0 when every case matches; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/docker-bump.test.sh

set -u

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$REPO_ROOT/scripts/ops/docker-bump.sh"
SYSID=7699904455714574369

# One root for every sandbox: `stage` runs in a $(...) subshell.
TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

# A fresh sandbox per case. Host state: $d/drift exists while the host is
# off the checked-out pins (INSYNC=1 removes it), $d/sysid is the running
# cluster, $d/head the checkout, $d/deployed the commit of the running app.
# RECORDED, TESTED and PREVIOUS fill the state files, HEAD_AT the checkout. Knobs, read by the
# stubs at run time:
# FAIL_CHECKOUT, FAIL_DEPLOY (fails past the drift guard), FAIL_CONVERGE,
# FAIL_FRESH, LOSE_VOLUME (the switch replaces the cluster), DB_DOWN,
# FAIL_BACKUP=<n> (the n-th backup cycle fails), BACKUP_KEY_MISSING,
# FAIL_BACKUP_KEY_LOAD, NO_GUARD (deploy.sh predates the drift guard),
# NO_APP (no app container), NO_IMAGE=<name> (gone from the registry),
# PINS_CHANGED / DIFF_ERROR (git diff exits 1 / 128), ON_MAIN (origin/main
# already carries the switched pins).
stage() {
  local d
  d="$(mktemp -d -p "$TMP_ROOT")"
  mkdir -p "$d/bin" "$d/repo/scripts/ops" "$d/state"
  echo "$SYSID" >"$d/sysid"
  echo "${HEAD_AT:-sha-old}" >"$d/head"
  echo sha-old >"$d/deployed"
  : >"$d/drift"
  : >"$d/calls"

  cat >"$d/bin/id" <<'EOF'
#!/usr/bin/env bash
echo "${FAKE_UID:-0}"
EOF
  cat >"$d/bin/sudo" <<'EOF'
#!/usr/bin/env bash
[[ "$1" == -u && "$2" == deploy ]] || { echo "sudo stub: unexpected $*" >&2; exit 99; }
shift 2
exec "$@"
EOF
  cat >"$d/bin/git" <<'EOF'
#!/usr/bin/env bash
[[ "$1" == -C ]] || { echo "git stub: unexpected $*" >&2; exit 99; }
shift 2
case "$1" in
  rev-parse) case "$2" in HEAD) cat "$STUB_DIR/head" ;; sha-*) echo "$2" ;; *) echo "sha-$2" ;; esac ;;
  fetch) echo "git $*" >>"$STUB_DIR/calls" ;;
  diff)
    echo "git $*" >>"$STUB_DIR/calls"
    [[ "${DIFF_ERROR:-0}" == 1 ]] && exit 128
    [[ "$3" == origin/main ]] && { [[ "${ON_MAIN:-0}" == 1 ]]; exit; }
    [[ "${PINS_CHANGED:-0}" != 1 ]]
    ;;
  *) echo "git stub: unexpected $*" >&2; exit 99 ;;
esac
EOF
  cat >"$d/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >>"$STUB_DIR/calls"
case "$*" in
  "exec projekt-manager-db-1 psql"*)
    [[ "${DB_DOWN:-0}" == 1 ]] && exit 1
    cat "$STUB_DIR/sysid"
    ;;
  "exec projekt-manager-backup-1 node /app/dist/server/backup-runner.js run")
    n=$(($(cat "$STUB_DIR/backups" 2>/dev/null || echo 0) + 1))
    echo "$n" >"$STUB_DIR/backups"
    [[ "${FAIL_BACKUP:-0}" != "$n" ]]
    ;;
  "exec projekt-manager-backup-1 test -s /run/backup-key/identity") [[ "${BACKUP_KEY_MISSING:-0}" != 1 ]] ;;
  "exec -it projekt-manager-backup-1 load-backup-key") [[ "${FAIL_BACKUP_KEY_LOAD:-0}" != 1 ]] ;;
  "inspect --format {{.Config.Image}} projekt-manager-app-1")
    [[ "${NO_APP:-0}" == 1 ]] && exit 1
    echo "ghcr.io/o/projekt-manager:sha-$(cat "$STUB_DIR/deployed")"
    ;;
  "manifest inspect "*) [[ "$3" != *"/${NO_IMAGE:-none}:"* ]] ;;
  "inspect "*" projekt-manager-caddy-1") echo "DOMAIN=pm.example.test" ;;
  *) echo "docker stub: unexpected $*" >&2; exit 99 ;;
esac
EOF
  cat >"$d/repo/scripts/deploy.sh" <<'EOF'
#!/usr/bin/env bash
# Like deploy.sh's CI check on a branch with no push run: no override, refused.
[[ "${1:-}" == --override-ci-check && "${2:-}" == "docker-bump switch to "* ]] || { echo "deploy refused: $*"; exit 1; }
shift 2
echo "deploy $1" >>"$STUB_DIR/calls"
[[ "${FAIL_CHECKOUT:-0}" == 1 ]] && exit 1
case "$1" in sha-*) echo "$1" ;; *) echo "sha-$1" ;; esac >"$STUB_DIR/head"
[[ -f "$STUB_DIR/drift" && "${NO_GUARD:-0}" != 1 ]] && { echo "ERROR: Docker host does not match the pins"; exit 1; }
cp "$STUB_DIR/head" "$STUB_DIR/deployed"
[[ "${FAIL_DEPLOY:-0}" != 1 ]]
EOF
  cat >"$d/repo/scripts/ops/docker-converge.sh" <<'EOF'
#!/usr/bin/env bash
if [[ "${1:-}" == --check ]]; then
  echo "converge check" >>"$STUB_DIR/calls"
  [[ ! -f "$STUB_DIR/drift" ]]
  exit
fi
echo "converge install $(cat "$STUB_DIR/head")" >>"$STUB_DIR/calls"
[[ "${FAIL_CONVERGE:-0}" == 1 ]] && exit 100
rm -f "$STUB_DIR/drift"
[[ "${LOSE_VOLUME:-0}" == 1 ]] && echo 1111 >"$STUB_DIR/sysid"
exit 0
EOF
  cat >"$d/repo/scripts/ops/docker-fresh-state.sh" <<'EOF'
#!/usr/bin/env bash
echo "fresh-state $(cat "$STUB_DIR/head")" >>"$STUB_DIR/calls"
[[ "${FAIL_FRESH:-0}" == 1 ]] && exit 1
mkdir "$STUB_DIR/docker.pre-revert-1" "$STUB_DIR/containerd.pre-revert-1"
rm -f "$STUB_DIR/drift"
exit 0
EOF
  chmod +x "$d/bin/"* "$d/repo/scripts/deploy.sh" "$d/repo/scripts/ops/"*
  [[ "${INSYNC:-0}" == 1 ]] && rm -f "$d/drift"
  [[ -z "${RECORDED:-}" ]] || echo "$RECORDED" >"$d/state/docker-bump-sysid"
  [[ -z "${TESTED:-}" ]] || echo "$TESTED" >"$d/state/docker-bump-tested"
  [[ -z "${PREVIOUS:-}" ]] || echo "$PREVIOUS" >"$d/state/docker-bump-previous"
  echo "$d"
}

# run <dir> [args...] — sets $rc and $out.
run() {
  local d="$1"
  shift
  out="$(PATH="$d/bin:$PATH" STUB_DIR="$d" DOCKER_BUMP_REPO_DIR="$d/repo" \
    DOCKER_BUMP_STATE_DIR="$d/state" DOCKER_ROOT="$d/docker" CONTAINERD_ROOT="$d/containerd" bash "$SCRIPT" "$@" 2>&1 </dev/null)"
  rc=$?
}

pass=0
fail=0
failures=()

ok() {
  pass=$((pass + 1))
  echo "  PASS — $1"
}
ko() {
  fail=$((fail + 1))
  failures+=("$1")
  echo "  FAIL — $1"
  [[ -n "${out:-}" ]] && sed 's/^/      | /' <<<"$out"
  sed 's/^/      calls: /' "$d/calls"
}
check() {
  local label="$1"
  shift
  if "$@"; then ok "$label"; else ko "$label"; fi
}
expect_rc() {
  local want="$1" label="$2"
  if [[ "$rc" == "$want" ]]; then ok "$label (exit $rc)"; else ko "$label (expected exit $want, got $rc)"; fi
}
called() { grep -qxF -- "$1" "$d/calls"; }
not_called() { ! grep -qF -- "$1" "$d/calls"; }
says() { grep -qF -- "$1" <<<"$out"; }
not_says() { ! says "$1"; }
line_of() { grep -nxF -m1 -- "$1" "$d/calls" | cut -d: -f1; }
before() {
  local a b
  a="$(line_of "$1")"
  b="$(line_of "$2")"
  [[ -n "$a" && -n "$b" && "$a" -lt "$b" ]]
}
# The calls that move the host, in order.
moves() { grep -E '^(deploy|converge install|fresh-state) ' "$d/calls" | paste -sd'|'; }
previous() { cat "$d/state/docker-bump-previous" 2>/dev/null || echo none; }
backups() { cat "$d/backups" 2>/dev/null || echo 0; }

REF=origin/renovate/docker-host
PSQL="docker exec projekt-manager-db-1 psql -U pm -d projekt_manager -tAc SELECT system_identifier FROM pg_control_system()"
BACKUP_RUN="docker exec projekt-manager-backup-1 node /app/dist/server/backup-runner.js run"

echo "Case: not root"
d="$(stage)"
FAKE_UID=1000 run "$d" switch "$REF"
expect_rc 2 "refuses"
check "nothing called" bash -c "[[ ! -s '$d/calls' ]]"

for args in "" "switch" "switch a b" "merge-check" "merge-check a b" "revert --bogus" "revert a b" "revert --fresh-state a b" "bogus"; do
  echo "Case: usage '$args'"
  d="$(stage)"
  # shellcheck disable=SC2086  # split the argument list on purpose
  run "$d" $args
  expect_rc 2 "usage error"
  check "nothing called" bash -c "[[ ! -s '$d/calls' ]]"
done

echo "Case: switch, happy path"
d="$(stage)"
run "$d" switch "$REF"
expect_rc 0 "accepted"
check "identifier read before the restore point" before "$PSQL" "$BACKUP_RUN"
check "restore point before the first deploy" before "$BACKUP_RUN" "deploy $REF"
check "first deploy, then converge to the ref's pins" before "deploy $REF" "converge install sha-$REF"
check "second deploy pins the checked-out SHA" before "converge install sha-$REF" "deploy sha-$REF"
check "two backup cycles" [ "$(backups)" == 2 ]
check "identifier recorded" [ "$(cat "$d/state/docker-bump-sysid")" == "$SYSID" ]
check "says PASS, numbered as in the runbook" says "PASS: acceptance 1, 2 and 4 at sha-$REF"
check "records the tested SHA" [ "$(cat "$d/state/docker-bump-tested")" == "sha-$REF" ]
check "records the commit it came from" [ "$(previous)" == sha-old ]
check "says the host stays on the pins" says "This host stays on these Docker versions"
check "prints the merge check" says "merge-check $REF"
check "prints the WireGuard check with the domain" says "curl -fsS https://pm.example.test/api/health"

echo "Case: switch, the pins are on main already"
d="$(stage)"
ON_MAIN=1 run "$d" switch sha-merged
expect_rc 0 "accepted"
check "no merge check: there is no PR to merge" not_says "merge-check"

echo "Case: switch, recorded identifier matches"
d="$(RECORDED=$SYSID stage)"
run "$d" switch "$REF"
expect_rc 0 "accepted"
check "record unchanged" [ "$(cat "$d/state/docker-bump-sysid")" == "$SYSID" ]

echo "Case: switch, running cluster is not the recorded one"
d="$(RECORDED=4242 stage)"
run "$d" switch "$REF"
expect_rc 1 "refuses"
check "no backup, no deploy" bash -c "! grep -qE 'backup-runner|^deploy' '$d/calls'"
check "says how to reset the record" says "sudo rm $d/state/docker-bump-sysid"
check "record kept" [ "$(cat "$d/state/docker-bump-sysid")" == 4242 ]

echo "Case: switch, database down"
d="$(stage)"
DB_DOWN=1 run "$d" switch "$REF"
expect_rc 1 "refuses"
check "no deploy" not_called "deploy "
check "nothing recorded" [ ! -e "$d/state/docker-bump-sysid" ]

echo "Case: switch, restore-point backup fails"
d="$(stage)"
FAIL_BACKUP=1 run "$d" switch "$REF"
expect_rc 1 "refuses"
check "no deploy" not_called "deploy "
check "says nothing changed, or revert mid-bump" says "nothing changed. Fix the stack; mid-bump (rolling forward), revert instead: step 5b or 5c"

echo "Case: switch, checkout fails"
d="$(stage)"
FAIL_CHECKOUT=1 run "$d" switch "$REF"
expect_rc 1 "fails"
check "no converge" not_called "converge install"
check "names the checkout" says "did not check out $REF"
check "says Docker is untouched" says "Next: Docker untouched"

echo "Case: switch, first deploy fails past the drift guard"
d="$(INSYNC=1 stage)"
FAIL_DEPLOY=1 run "$d" switch "$REF"
expect_rc 1 "fails"
check "no converge" not_called "converge install"
check "names it" says "not at the drift guard"

echo "Case: switch, host already on the ref's pins"
d="$(INSYNC=1 stage)"
run "$d" switch "$REF"
expect_rc 0 "accepted"
check "one deploy" [ "$(grep -c '^deploy' "$d/calls")" == 1 ]
check "no converge" not_called "converge install"
check "says so" says "already on the pins"
check "backup after the deploy" [ "$(backups)" == 2 ]

echo "Case: switch, converge fails"
d="$(stage)"
FAIL_CONVERGE=1 run "$d" switch "$REF"
expect_rc 1 "fails"
check "no second deploy" not_called "deploy sha-"
check "points to the revert" says "Next: revert, step 5"

echo "Case: switch, second deploy fails"
d="$(stage)"
FAIL_DEPLOY=1 run "$d" switch "$REF"
expect_rc 1 "fails"
check "no backup after it" [ "$(backups)" == 1 ]
check "names the deploy" says "FAIL: deploy.sh sha-$REF"

echo "Case: switch, backup key missing, pasted now"
d="$(stage)"
BACKUP_KEY_MISSING=1 run "$d" switch "$REF"
expect_rc 0 "accepted"
check "asked for the paste" called "docker exec -it projekt-manager-backup-1 load-backup-key"

echo "Case: switch, backup key paste fails"
d="$(stage)"
BACKUP_KEY_MISSING=1 FAIL_BACKUP_KEY_LOAD=1 run "$d" switch "$REF"
expect_rc 1 "fails"
check "no backup after it" [ "$(backups)" == 1 ]

echo "Case: switch, backup after the switch fails"
d="$(stage)"
FAIL_BACKUP=2 run "$d" switch "$REF"
expect_rc 1 "fails"
check "names it" says "FAIL: backup cycle after the switch"

echo "Case: switch, the switch replaced the cluster"
d="$(stage)"
LOSE_VOLUME=1 run "$d" switch "$REF"
expect_rc 1 "fails"
check "names both identifiers" says "system_identifier is 1111, recorded $SYSID"
check "no tested SHA recorded" [ ! -e "$d/state/docker-bump-tested" ]
check "points to the restore" says "step 5d"

echo "Case: switch, refused before it changes anything"
d="$(PREVIOUS=sha-before stage)"
FAIL_BACKUP=1 run "$d" switch "$REF"
expect_rc 1 "refuses"
check "record unchanged" [ "$(previous)" == sha-before ]

echo "Case: switch, the deployed commit is unknown"
d="$(stage)"
NO_APP=1 run "$d" switch "$REF"
expect_rc 1 "refuses"
check "host not moved" [ -z "$(moves)" ]

echo "Case: switch again after a failed one that left its own commit running"
d="$(PREVIOUS=sha-before stage)"
PINS_CHANGED=1 run "$d" switch "$REF"
expect_rc 0 "accepted"
check "compares the pins of the two commits" called "git diff --quiet sha-before sha-old -- docker/host-versions.txt"
check "keeps the commit from before the failed one" [ "$(previous)" == sha-before ]

echo "Case: switch, an older record, the deployed commit has the same pins"
d="$(PREVIOUS=sha-before stage)"
run "$d" switch "$REF"
expect_rc 0 "accepted"
check "records the deployed commit" [ "$(previous)" == sha-old ]

echo "Case: switch again, the accepted one still deployed"
d="$(PREVIOUS=sha-before TESTED=sha-old stage)"
run "$d" switch "$REF"
expect_rc 0 "accepted"
check "keeps the commit from before it" [ "$(previous)" == sha-before ]

echo "Case: switch, a deploy refused at the drift guard moved the checkout"
d="$(HEAD_AT=sha-refused stage)"
run "$d" switch "$REF"
expect_rc 0 "accepted"
check "records the commit that runs, not the checkout" [ "$(previous)" == sha-old ]

echo "Case: switch, another commit deployed since the accepted one"
d="$(PREVIOUS=sha-before TESTED=sha-accepted stage)"
PINS_CHANGED=1 run "$d" switch "$REF"
expect_rc 0 "accepted"
check "records the deployed commit" [ "$(previous)" == sha-old ]

echo "Case: revert, happy path"
d="$(RECORDED=$SYSID PREVIOUS=sha-before stage)"
run "$d" revert
expect_rc 0 "accepted"
check "deploys before anything else" bash -c "head -n1 '$d/calls' | grep -qx 'deploy sha-before'"
check "back to the recorded commit's pins" [ "$(moves)" == "deploy sha-before|converge install sha-before|deploy sha-before" ]
check "one backup cycle" [ "$(backups)" == 1 ]
check "record used up" [ "$(previous)" == none ]
check "says close the PR" says "close it after the schedule window"

echo "Case: revert an accepted switch, nothing deployed since"
d="$(RECORDED=$SYSID PREVIOUS=sha-before TESTED=sha-old stage)"
run "$d" revert
expect_rc 0 "accepted"
check "back to the recorded commit" [ "$(moves)" == "deploy sha-before|converge install sha-before|deploy sha-before" ]
check "tested SHA gone" [ ! -e "$d/state/docker-bump-tested" ]

echo "Case: revert, another commit deployed since the accepted switch"
d="$(RECORDED=$SYSID PREVIOUS=sha-before TESTED=sha-accepted stage)"
run "$d" revert
expect_rc 1 "refuses"
check "host not moved" [ -z "$(moves)" ]
check "asks for the commit" says "revert [--fresh-state] <ref>"

echo "Case: revert, no recorded commit"
d="$(RECORDED=$SYSID stage)"
run "$d" revert
expect_rc 1 "refuses"
check "host not moved" [ -z "$(moves)" ]
check "asks for the commit" says "revert [--fresh-state] <ref>"

echo "Case: revert to a named commit"
d="$(RECORDED=$SYSID PREVIOUS=sha-before TESTED=sha-accepted stage)"
run "$d" revert origin/main
expect_rc 0 "accepted"
check "goes there, not to the record" [ "$(moves)" == "deploy origin/main|converge install sha-origin/main|deploy sha-origin/main" ]

echo "Case: revert to a named commit fails"
d="$(RECORDED=$SYSID PREVIOUS=sha-before TESTED=sha-accepted stage)"
FAIL_CONVERGE=1 run "$d" revert origin/main
expect_rc 1 "fails"
check "drops the record the guard refused" [ "$(previous)" == none ]

echo "Case: revert to a named commit fails, after a failed switch"
d="$(RECORDED=$SYSID PREVIOUS=sha-before stage)"
FAIL_CHECKOUT=1 run "$d" revert sha-typo
expect_rc 1 "fails"
check "record kept" [ "$(previous)" == sha-before ]

echo "Case: revert, no recorded identifier"
d="$(PREVIOUS=sha-before stage)"
run "$d" revert
expect_rc 0 "accepted"
check "warns check 4 skipped" says "check 4 skipped"
check "records nothing" [ ! -e "$d/state/docker-bump-sysid" ]

echo "Case: revert --fresh-state"
d="$(RECORDED=$SYSID PREVIOUS=sha-before stage)"
run "$d" revert --fresh-state
expect_rc 0 "accepted"
check "fresh state in place of the converge" [ "$(moves)" == "deploy sha-before|fresh-state sha-before|deploy sha-before" ]
check "ends with the command that deletes the old state" says "sudo rm -rf $d/docker.pre-revert-1 $d/containerd.pre-revert-1"

echo "Case: revert, no old state left"
d="$(RECORDED=$SYSID PREVIOUS=sha-before stage)"
run "$d" revert
expect_rc 0 "accepted"
check "nothing to delete" not_says "rm -rf"

for image in projekt-manager projekt-manager-backup projekt-manager-db; do
  echo "Case: revert --fresh-state, the registry no longer has $image"
  d="$(RECORDED=$SYSID PREVIOUS=sha-before stage)"
  NO_IMAGE=$image run "$d" revert --fresh-state
  expect_rc 1 "refuses"
  check "Docker not stopped" not_called "fresh-state "
  check "names the image" says "/$image:sha-sha-before"
done

echo "Case: revert --fresh-state after a downgrade whose deploy failed"
d="$(INSYNC=1 RECORDED=$SYSID PREVIOUS=sha-before stage)"
FAIL_DEPLOY=1 run "$d" revert --fresh-state
check "goes on to the fresh state" called "fresh-state sha-before"

echo "Case: revert --fresh-state to a named commit"
d="$(RECORDED=$SYSID stage)"
run "$d" revert --fresh-state origin/main
expect_rc 0 "accepted"
check "goes there" [ "$(moves)" == "deploy origin/main|fresh-state sha-origin/main|deploy sha-origin/main" ]

echo "Case: revert, converge fails"
d="$(RECORDED=$SYSID PREVIOUS=sha-before stage)"
FAIL_CONVERGE=1 run "$d" revert
expect_rc 1 "fails"
check "points to 5c" says "Next: step 5c, or 5d"
check "record kept for it" [ "$(previous)" == sha-before ]

echo "Case: revert --fresh-state fails"
d="$(RECORDED=$SYSID PREVIOUS=sha-before stage)"
FAIL_FRESH=1 run "$d" revert --fresh-state
expect_rc 1 "fails"
check "no deploy after it" [ "$(moves)" == "deploy sha-before|fresh-state sha-before" ]
check "points to its own message, then 5d" says "Next: docker-fresh-state.sh says above what it moved; then step 5d"

echo "Case: revert, the cluster changed"
d="$(RECORDED=4242 PREVIOUS=sha-before stage)"
run "$d" revert
expect_rc 1 "fails"
check "points to the restore" says "step 5d"

echo "Case: switch, the ref predates the drift guard"
d="$(stage)"
NO_GUARD=1 run "$d" switch "$REF"
expect_rc 1 "fails"
check "no converge" not_called "converge install"
check "names it" says "deployed without the drift guard"
check "no tested SHA recorded" [ ! -e "$d/state/docker-bump-tested" ]

echo "Case: revert, the commit predates the drift guard"
d="$(RECORDED=$SYSID PREVIOUS=sha-before stage)"
NO_GUARD=1 run "$d" revert
expect_rc 1 "fails, no false PASS"
check "names it" says "deployed without the drift guard"
check "no PASS" not_says "PASS"

echo "Case: switch clears a stale tested SHA up front"
d="$(TESTED=sha-stale stage)"
FAIL_CONVERGE=1 run "$d" switch "$REF"
expect_rc 1 "fails"
check "stale record gone" [ ! -e "$d/state/docker-bump-tested" ]

echo "Case: merge-check, pins unchanged"
d="$(TESTED=sha-tested stage)"
run "$d" merge-check "$REF"
expect_rc 0 "merge"
check "fetches first" before "git fetch -q origin" "git diff --quiet sha-tested $REF -- docker/host-versions.txt"
check "says merge" says "unchanged since the accepted switch at sha-tested: merge"
check "touches nothing else" bash -c "! grep -qE '^(deploy|converge|docker)' '$d/calls'"

echo "Case: merge-check, pins changed"
d="$(TESTED=sha-tested stage)"
PINS_CHANGED=1 run "$d" merge-check "$REF"
expect_rc 1 "no merge"
check "says repeat step 2" says "repeat step 2"

echo "Case: merge-check, comparison fails"
d="$(TESTED=sha-tested stage)"
DIFF_ERROR=1 run "$d" merge-check "$REF"
expect_rc 1 "no merge"
check "says it could not compare" says "cannot compare sha-tested with $REF"

echo "Case: merge-check, no accepted switch"
d="$(stage)"
run "$d" merge-check "$REF"
expect_rc 1 "no merge"
check "says run step 2" says "run step 2 first"
check "no git call" not_called "git "

echo "Case: merge-check, not root"
d="$(TESTED=sha-tested stage)"
FAKE_UID=1000 run "$d" merge-check "$REF"
expect_rc 2 "refuses"

echo
echo "Result: $pass passed, $fail failed"
if ((fail > 0)); then
  printf '  - %s\n' "${failures[@]}"
  exit 1
fi
