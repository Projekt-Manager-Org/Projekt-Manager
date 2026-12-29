#!/usr/bin/env bash
#
# Workstation backup drill, and disaster-recovery §1–2
# (docs/ops/backup/drills.md, recovery.md).
#
#   scripts/ops/drill-backup.sh --list
#   scripts/ops/drill-backup.sh [--ts <timestamp>] [--out <dir>]
#
# 1. The running backup container on the VPS downloads the newest (or
#    named) encrypted pair: `backup-runner fetch`. The storage credentials stay
#    on the VPS; only ciphertext crosses SSH.
# 2. The workstation's own `age` decrypts it with the pasted identity, in
#    tmpfs. Exercising the workstation toolchain is the point of this
#    drill: the in-container drill already covers the VPS side.
# 3. The same image tag, pulled locally with no network, restores the
#    dump and compares it with its manifest: `backup-runner verify`, the
#    in-container drill's own check.
# 4. Prints one line for the operations record.
#
# --out keeps the verified plaintext dump (mode 0600) for
# docs/ops/backup/recovery.md §3. It leaves tmpfs there: the directory is
# the operator's to protect.

set -euo pipefail

# shellcheck source=scripts/ops/lib/operator.sh
. "$(dirname "$0")/lib/operator.sh"

CONTAINER="projekt-manager-backup-1"
RUNNER="/app/dist/server/backup-runner.js"

# A backup timestamp as backup-runner names its objects. Checked here as
# well: the value travels through the remote shell.
STAMP_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'

usage() {
  echo "usage: ${0##*/} --list | [--ts <timestamp>] [--out <dir>]" >&2
  exit 2
}

ts=""
out=""
list=0
while [ $# -gt 0 ]; do
  case "$1" in
    --list) list=1 ;;
    --ts) ts="${2:-}"; [ -n "$ts" ] || usage; shift ;;
    --out) out="${2:-}"; [ -n "$out" ] || usage; shift ;;
    *) usage ;;
  esac
  shift
done

op_require ssh docker "$AGE"

if [ "$list" -eq 1 ]; then
  op_ssh docker exec "$CONTAINER" node "$RUNNER" list
  exit 0
fi

if [ -n "$ts" ] && [[ ! "$ts" =~ $STAMP_RE ]]; then
  op_die "--ts must be a backup timestamp from --list, e.g. 2026-04-17T02:00:12.345Z"
fi
if [ -n "$out" ]; then
  [ -d "$out" ] || op_die "--out: '$out' is not a directory"
fi

op_workdir

record() {
  printf 'Record: %s backup drill %s %s (workstation age %s, image %s)\n' \
    "$(date -u +%Y-%m-%d)" "${stamp:--}" "$1" "$("$AGE" --version)" "${image##*:}"
}

image="$(op_ssh docker inspect --format "'{{.Config.Image}}'" "$CONTAINER")" ||
  op_die "cannot inspect $CONTAINER on $SSH_TARGET"
echo "Backup image: $image" >&2

# Fetch into the container's /tmp, copy it over, remove it. Should the
# connection break first: the prefix is the one the container deletes when it
# starts (src/server/services/backupWorkDir.ts).
remote="$(op_ssh docker exec "$CONTAINER" mktemp -d /tmp/backup-work-XXXXXX)"
[[ "$remote" =~ ^/tmp/backup-work-[A-Za-z0-9]+$ ]] || op_die "unexpected remote directory '$remote'"
fetch_args=(fetch "$remote")
[ -n "$ts" ] && fetch_args+=(--ts "$ts")
stamp="$(op_ssh docker exec "$CONTAINER" node "$RUNNER" "${fetch_args[@]}")" || stamp=""
[[ "$stamp" =~ $STAMP_RE ]] || stamp=""
copied=0
if [ -n "$stamp" ]; then
  copied=1
  for f in "$stamp.dump.age" "$stamp.manifest.json.age"; do
    op_ssh docker exec "$CONTAINER" cat "$remote/$f" >"$OP_WORK/$f" || copied=0
  done
fi
op_ssh docker exec "$CONTAINER" rm -rf "$remote"
if [ "$copied" -eq 0 ]; then
  record "FAILED (fetch)"
  exit 1
fi
echo "Backup: $stamp" >&2

op_paste_identity "$OP_WORK/identity.txt" "the backup identity"
decrypted=1
"$AGE" -d -i "$OP_WORK/identity.txt" -o "$OP_WORK/dump" "$OP_WORK/$stamp.dump.age" &&
  "$AGE" -d -i "$OP_WORK/identity.txt" -o "$OP_WORK/manifest.json" "$OP_WORK/$stamp.manifest.json.age" ||
  decrypted=0
rm -f "$OP_WORK/identity.txt"
if [ "$decrypted" -eq 0 ]; then
  record "FAILED (decrypt)"
  exit 1
fi

# The image runs as uid 70, so the plaintexts must be readable to it.
# Mounted file by file: the 0700 tmpfs directory around them stays
# closed to every other host user. No log driver: a failing restore's
# message can quote row data.
chmod 0644 "$OP_WORK/dump" "$OP_WORK/manifest.json"
docker image inspect "$image" >/dev/null 2>&1 || docker pull --quiet "$image" >/dev/null
if ! docker run --rm --network none --log-driver none \
  --read-only --tmpfs /tmp:rw,size=1g \
  -v "$OP_WORK/dump:/w/dump:ro" \
  -v "$OP_WORK/manifest.json:/w/manifest.json:ro" \
  "$image" verify /w/dump /w/manifest.json; then
  record "FAILED (verify)"
  exit 1
fi

if [ -n "$out" ]; then
  cp "$OP_WORK/dump" "$out/$stamp.dump"
  echo "Kept: $out/$stamp.dump" >&2
fi
record ok
