#!/usr/bin/env bash
# Switches the server to the Docker pins of a ref, runs the acceptance and
# leaves it there, or reverts it: steps 2-4 (switch, merge-check) and 5b/5c
# (revert) of the Docker bump runbook (docs/ops/server-setup.md
# § Upgrading pinned versions).
#
# Usage:
#   sudo scripts/ops/docker-bump.sh switch <ref>                     # e.g. origin/renovate/docker-host
#   sudo scripts/ops/docker-bump.sh merge-check <ref>                # pins unchanged since the accepted switch?
#   sudo scripts/ops/docker-bump.sh revert [--fresh-state] [<ref>]   # back to the commit before the switch
#
# switch:      record the Postgres system_identifier, restore point (one
#              backup cycle), record the deployed commit, move the host,
#              acceptance; on PASS, record the SHA.
# merge-check: compares that SHA's pins with the ref's. The PR rebases
#              when main moves, so its head is no longer the tested SHA.
# revert:      move the host to the recorded commit, acceptance. Needs no
#              healthy stack first. Not to origin/main: once the PR is
#              merged, main carries the pins to undo.
#
# Moving the host: `deploy.sh <ref>` checks out the ref's pins and refuses at
# the drift guard; converge (revert --fresh-state: docker-fresh-state.sh);
# `deploy.sh <sha>`, the SHA the first deploy checked out, even if the
# branch moved since. A host already on the ref's pins deploys once. Both
# pass --override-ci-check: a PR branch has no push run, and a revert must not wait
# for main's. A refusal by that check would read as drift and move Docker.
#
# Acceptance, numbered as in the runbook:
#   1. The last deploy.sh exits 0 (containers up, binary key loaded, health
#      inside the app and through Caddy) and the backup key is loaded.
#   2. One backup cycle exits 0.
#   3. From a WireGuard client: printed, it cannot run from here.
#   4. The system_identifier equals the recorded one: the same Postgres
#      cluster. A lost volume comes back empty and still reports healthy.
#
# The identifier is recorded once, in $SYSID_FILE, and outlives a round:
# it names the cluster. `switch` refuses when the running cluster differs
# from the record; delete the file only after replacing the cluster on
# purpose (a restore or a reseed). The tested SHA ($TESTED_FILE) lives
# from an accepted switch to the next switch or revert, the commit before
# it ($PREVIOUS_FILE) to the next switch or accepted revert.
#
# Interactive: deploy.sh asks for the secrets passphrase and the key
# pastes, docker-fresh-state.sh before it stops Docker.
#
# Exit codes: 0 accepted / pins unchanged; 1 failed (names the check and
# what next) / pins changed; 2 usage or not root.
set -euo pipefail

REPO_DIR="${DOCKER_BUMP_REPO_DIR:-/opt/projekt-manager}"
STATE_DIR="${DOCKER_BUMP_STATE_DIR:-/var/lib/projekt-manager}"
SYSID_FILE="$STATE_DIR/docker-bump-sysid"
TESTED_FILE="$STATE_DIR/docker-bump-tested"
PREVIOUS_FILE="$STATE_DIR/docker-bump-previous"
# Where docker-fresh-state.sh leaves the old state: next to these.
DOCKER_ROOT="${DOCKER_ROOT:-/var/lib/docker}"
CONTAINERD_ROOT="${CONTAINERD_ROOT:-/var/lib/containerd}"
PINS=docker/host-versions.txt
IMAGE=ghcr.io/projekt-manager-org/projekt-manager
APP=projekt-manager-app-1
DB=projekt-manager-db-1
BACKUP=projekt-manager-backup-1
CADDY=projekt-manager-caddy-1
RUNBOOK="docs/ops/server-setup.md § Upgrading pinned versions"
UNTOUCHED="Docker untouched; fix the deploy (output above) and re-run"

usage() {
  echo "usage: sudo $0 switch <ref> | merge-check <ref> | revert [--fresh-state] [<ref>]" >&2
  exit 2
}

# fail <what> — names the failed check and the next runbook step.
fail() {
  echo >&2
  echo "FAIL: $1" >&2
  echo "Next: $next ($RUNBOOK)" >&2
  exit 1
}

as_deploy() { sudo -u deploy "$@"; }

sysid() {
  docker exec "$DB" psql -U pm -d projekt_manager -tAc \
    'SELECT system_identifier FROM pg_control_system()' | tr -d '[:space:]'
}

backup_cycle() {
  echo "==> One backup cycle"
  docker exec "$BACKUP" node /app/dist/server/backup-runner.js run
}

# remember_previous — records the commit a revert returns to: the deployed
# one, unless a switch put it there. Then the record stays: the accepted
# commit, still deployed, or the one of a failed switch (no tested SHA, other
# pins than the recorded commit).
remember_previous() {
  local image cur prev="" keep=0
  image="$(docker inspect --format '{{.Config.Image}}' "$APP" 2>/dev/null)" || image=""
  [[ "$image" == *:sha-?* ]] || fail "cannot tell which commit is deployed (image of $APP: '${image:-none}')"
  cur="${image##*:sha-}"
  [[ ! -r "$PREVIOUS_FILE" ]] || prev="$(<"$PREVIOUS_FILE")"
  if [[ -n "$prev" ]]; then
    if [[ -r "$TESTED_FILE" ]]; then
      [[ "$cur" != "$(<"$TESTED_FILE")" ]] || keep=1
    else
      as_deploy git -C "$REPO_DIR" diff --quiet "$prev" "$cur" -- "$PINS" || keep=1
    fi
  fi
  ((keep == 0)) || cur="$prev"
  echo "$cur" >"$PREVIOUS_FILE"
  echo "A revert returns to $cur."
}

# revert_target — prints the recorded commit. Refuses when something else was
# deployed since the accepted switch: the record would take the app back too.
revert_target() {
  local head
  next="name the commit to return to: sudo $0 revert [--fresh-state] <ref>"
  [[ -r "$PREVIOUS_FILE" ]] || fail "no commit recorded before a switch ($PREVIOUS_FILE)"
  if [[ -r "$TESTED_FILE" ]]; then
    head="$(as_deploy git -C "$REPO_DIR" rev-parse HEAD)"
    [[ "$head" == "$(<"$TESTED_FILE")" ]] ||
      fail "$head was checked out since the switch; the recorded $(<"$PREVIOUS_FILE") would take the app back too"
  fi
  cat "$PREVIOUS_FILE"
}

# require_images <sha> — a fresh state drops the host's image cache, and the
# registry keeps only recent commits (ADR-0011 § Retention).
require_images() {
  local ref
  for ref in "$IMAGE:sha-$1" "$IMAGE-backup:sha-$1" "$IMAGE-db:sha-$1"; do
    docker manifest inspect "$ref" >/dev/null || {
      next="Docker not stopped. Image gone: open a PR that puts the old pins back, wait for its CI, then revert --fresh-state origin/<its branch>"
      fail "cannot find $ref in the registry (output above)"
    }
  done
}

# move_host <ref> <converge|fresh-state> — sets $sha to the deployed SHA.
move_host() {
  local ref="$1" how="$2" head want after="$next"
  local override=(--override-ci-check "docker-bump switch to $ref")
  next="$UNTOUCHED"
  echo "==> deploy.sh $ref (checks out its pins; refuses on drift)"
  if as_deploy "$REPO_DIR/scripts/deploy.sh" "${override[@]}" "$ref"; then
    # A ref older than the drift guard deploys on any Docker.
    if ! "$REPO_DIR/scripts/ops/docker-converge.sh" --check; then
      next="pick a ref that carries $PINS; $after"
      fail "deploy.sh $ref deployed without the drift guard: the host is not on the ref's pins"
    fi
    sha="$(as_deploy git -C "$REPO_DIR" rev-parse HEAD)"
    echo "Host already on the pins of $ref: deployed once, nothing to switch."
    next="$after"
    return 0
  fi
  head="$(as_deploy git -C "$REPO_DIR" rev-parse HEAD)"
  want="$(as_deploy git -C "$REPO_DIR" rev-parse "$ref")" || want=""
  [[ "$head" == "$want" ]] || fail "deploy.sh did not check out $ref (HEAD is $head)"
  if ! "$REPO_DIR/scripts/ops/docker-converge.sh" --check >/dev/null 2>&1; then
    echo "Refused on drift, as expected."
  elif [[ "$how" == fresh-state ]]; then
    echo "The pins are installed, but the deploy failed (output above): on to the fresh state."
  else
    fail "deploy.sh $ref failed, but not at the drift guard (output above)"
  fi
  next="$after"
  sha="$head"
  if [[ "$how" == fresh-state ]]; then
    require_images "$sha"
    next="docker-fresh-state.sh says above what it moved; then step 5d"
    "$REPO_DIR/scripts/ops/docker-fresh-state.sh" || fail "docker-fresh-state.sh (output above)"
    next="$after"
  else
    echo "==> Converge to the pins of $sha"
    "$REPO_DIR/scripts/ops/docker-converge.sh" || fail "converge (output above)"
  fi
  echo "==> deploy.sh $sha"
  as_deploy "$REPO_DIR/scripts/deploy.sh" "${override[@]}" "$sha" || fail "deploy.sh $sha (output above)"
}

# accept <recorded system_identifier, may be empty>
accept() {
  local recorded="$1" now
  if ! docker exec "$BACKUP" test -s /run/backup-key/identity 2>/dev/null; then
    echo "==> Backup key not loaded; paste it now"
    docker exec -it "$BACKUP" load-backup-key || fail "backup key not loaded"
  fi
  backup_cycle || fail "backup cycle after the switch"
  now="$(sysid)" || now=""
  [[ -n "$now" ]] || fail "cannot read the Postgres system_identifier"
  if [[ -z "$recorded" ]]; then
    echo "WARN: no recorded system_identifier ($SYSID_FILE); check 4 skipped, now $now" >&2
  elif [[ "$now" != "$recorded" ]]; then
    next="restore from backup, step 5d"
    fail "system_identifier is $now, recorded $recorded: not the same Postgres cluster"
  fi
}

wg_hint() {
  local domain
  domain="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$CADDY" 2>/dev/null |
    sed -n 's/^DOMAIN=//p')" || domain=""
  echo "  - Check 3, from a WireGuard client: curl -fsS https://${domain:-<DOMAIN>}/api/health   # \"status\":\"ok\""
}

# merge_check <ref> — in the VPS clone, which still holds the tested SHA
# after a rebase moved the branch past it.
merge_check() {
  local ref="$1" tested rc=0
  if [[ ! -r "$TESTED_FILE" ]]; then
    echo "error: no accepted switch recorded ($TESTED_FILE): run step 2 first" >&2
    exit 1
  fi
  tested="$(<"$TESTED_FILE")"
  as_deploy git -C "$REPO_DIR" fetch -q origin
  as_deploy git -C "$REPO_DIR" diff --quiet "$tested" "$ref" -- "$PINS" || rc=$?
  case "$rc" in
    0) echo "Pins of $ref unchanged since the accepted switch at $tested: merge." ;;
    1)
      echo "Pins of $ref changed since the accepted switch at $tested: repeat step 2." >&2
      exit 1
      ;;
    *)
      echo "error: cannot compare $tested with $ref (git exit $rc, output above)" >&2
      exit 1
      ;;
  esac
}

main() {
  local mode="${1:-}" ref how=converge cur recorded="" old_state
  case "$mode" in
    switch | merge-check)
      [[ $# -eq 2 ]] || usage
      ref="$2"
      ;;
    revert)
      next="step 5c, or 5d"
      shift
      if [[ "${1:-}" == --fresh-state ]]; then
        how=fresh-state
        next="restore from backup, step 5d"
        shift
      fi
      [[ $# -le 1 && "${1:-}" != -* ]] || usage
      ref="${1:-}"
      ;;
    *) usage ;;
  esac
  if [[ "$(id -u)" != 0 ]]; then
    echo "error: run as root, with sudo" >&2
    exit 2
  fi
  if [[ "$mode" == merge-check ]]; then
    merge_check "$ref"
    return
  fi
  [[ -r "$SYSID_FILE" ]] && recorded="$(<"$SYSID_FILE")"

  if [[ "$mode" == switch ]]; then
    cat <<EOF
Switches this host to the Docker versions of $ref. It stays on them.
  1. Backup; the app keeps running.
  2. Docker is installed and restarts: the app goes down.
  3. deploy.sh asks for the passphrase of secrets.env.age, the binary keyring
     (the app is up again) and the backup key. Have all three ready.
  4. Backup; the app keeps running.
EOF
    # Nothing changes until the restore point exists.
    next="nothing changed. Fix the stack; mid-bump (rolling forward), revert instead: step 5b or 5c"
    cur="$(sysid)" || fail "cannot read the Postgres system_identifier"
    [[ -n "$cur" ]] || fail "cannot read the Postgres system_identifier"
    if [[ -z "$recorded" ]]; then
      install -d -m 700 "$STATE_DIR"
      echo "$cur" >"$SYSID_FILE"
      recorded="$cur"
      echo "Recorded system_identifier $cur in $SYSID_FILE"
    elif [[ "$cur" != "$recorded" ]]; then
      fail "the running cluster ($cur) is not the recorded one ($recorded). Replaced on purpose (restore, reseed)? Then: sudo rm $SYSID_FILE"
    fi
    backup_cycle || fail "restore-point backup"
    remember_previous
    next="revert, step 5"
  else
    if [[ -n "$ref" ]]; then
      # After an accepted switch the record may be stale, and the guard ends
      # with the tested SHA: a retry without the ref must not use it. After a
      # failed switch it is still the way back.
      [[ ! -e "$TESTED_FILE" ]] || rm -f "$PREVIOUS_FILE"
    else
      ref="$(revert_target)" || exit 1
    fi
    echo "Reverts this host to $ref: its Docker versions and its app."
    echo "deploy.sh asks for the passphrase of secrets.env.age, the binary keyring and the backup key."
  fi
  # Moving the host invalidates the last accepted switch until a new one passes.
  rm -f "$TESTED_FILE"

  move_host "$ref" "$how"
  accept "$recorded"

  echo
  echo "PASS: acceptance 1, 2 and 4 at $sha. This host stays on these Docker versions. By hand:"
  wg_hint
  if [[ "$mode" == switch ]]; then
    echo "$sha" >"$TESTED_FILE"
    # Pins that main carries already have no PR left to merge.
    as_deploy git -C "$REPO_DIR" diff --quiet origin/main "$sha" -- "$PINS" ||
      echo "  - Before merging the PR: sudo $0 merge-check $ref"
  else
    rm -f "$PREVIOUS_FILE"
    shopt -s nullglob
    old_state=("$DOCKER_ROOT".pre-revert-* "$CONTAINERD_ROOT".pre-revert-*)
    ((${#old_state[@]} == 0)) || echo "  - Delete the old Docker state: sudo rm -rf ${old_state[*]}"
    echo "  - PR still open: close it after the schedule window."
  fi
}

# The deploys check out other versions of this file while it runs: parse
# everything first: main and exit on one line.
main "$@"; exit
