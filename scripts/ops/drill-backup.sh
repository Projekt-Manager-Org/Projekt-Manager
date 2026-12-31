#!/usr/bin/env bash
#
# Workstation backup drill (docs/ops/backup/drills.md).
#
#   scripts/ops/drill-backup.sh --list
#   scripts/ops/drill-backup.sh [--ts <timestamp>]
#
# Fetches the newest (or named) backup, decrypts and checks it on this
# workstation (lib/backup.sh), and prints one line for the operations record.
# Exercising the workstation's toolchain and the pasted identity is the point:
# the in-container drill already covers the VPS side.

set -euo pipefail

# shellcheck source=scripts/ops/lib/operator.sh
. "$(dirname "$0")/lib/operator.sh"
# shellcheck source=scripts/ops/lib/backup.sh
. "$(dirname "$0")/lib/backup.sh"

usage() {
  echo "usage: ${0##*/} --list | [--ts <timestamp>]" >&2
  exit 2
}

ts=""
list=0
while [ $# -gt 0 ]; do
  case "$1" in
    --list) list=1 ;;
    --ts) ts="${2:-}"; [ -n "$ts" ] || usage; shift ;;
    *) usage ;;
  esac
  shift
done

op_require ssh docker "$AGE"

if [ "$list" -eq 1 ]; then
  op_backup_list
  exit 0
fi

if [ -n "$ts" ] && [[ ! "$ts" =~ $BACKUP_STAMP_RE ]]; then
  op_die "--ts must be a backup timestamp from --list, e.g. 2026-04-17T02:00:12.345Z"
fi

op_workdir

image="$(op_backup_image)"
echo "Backup image: $image" >&2
op_backup_get_image "$image"

record() {
  printf 'Record: %s backup drill %s %s (workstation age %s, image %s)\n' \
    "$(date -u +%Y-%m-%d)" "${BACKUP_STAMP:--}" "$1" "$("$AGE" --version)" "${image##*:}"
}
failed() {
  record "FAILED ($1)"
  exit 1
}

op_backup_fetch "$ts" || failed fetch
op_paste_identity "$OP_WORK/identity.txt" "the backup identity"
op_backup_decrypt "$OP_WORK/identity.txt" || failed decrypt
op_backup_verify "$image" || failed verify
record ok
