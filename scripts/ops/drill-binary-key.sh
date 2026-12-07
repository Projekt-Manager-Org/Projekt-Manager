#!/usr/bin/env bash
#
# Monthly binary-key drill (docs/ops/binary-key/drills.md).
#
#   scripts/ops/drill-binary-key.sh
#
# Proves a custody copy of the binary keyring decrypts live B2
# ciphertext, through the recovery tool a disaster would use. The script
# does the bookkeeping; the operator uploads and deletes the sample in
# the browser, pastes the keyring and the read-only recovery key, and
# judges the recovered file.
#
# Over SSH: the sample's object key from the database (the newest
# attachment since the start), and the storage endpoint, bucket, region
# and key prefix from the running app container.

set -euo pipefail

# shellcheck source=scripts/ops/lib/operator.sh
. "$(dirname "$0")/lib/operator.sh"

REPO_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
KEY_RE='^attachments/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+\.orig$'

DB_CONTAINER="projekt-manager-db-1"

[ $# -eq 0 ] || { echo "usage: ${0##*/}" >&2; exit 2; }
op_require ssh npx jq file "$AGE" "$KEYGEN"
op_workdir

# The sample is the newest upload from here on; the margin absorbs clock
# skew between the workstation and the VPS.
since="$(date -u -d '-2 min' +%FT%TZ)"

# newest_upload: "<object key>|<filename>" of the newest attachment since
# $since whose upload completed, or nothing. Every value in the query is
# a constant or $since.
newest_upload() {
  op_ssh "docker exec $DB_CONTAINER psql -U pm -d projekt_manager -tAc \"SELECT original_key || '|' || filename FROM attachments WHERE created_at >= '$since' AND status <> 'pending' ORDER BY created_at DESC LIMIT 1\"" ||
    op_die "cannot read the newest attachment from $DB_CONTAINER on $SSH_TARGET"
}

read -rp "Upload a fresh photo or small PDF to the drill project, then press Enter. " _ ||
  op_die "no input"
while :; do
  row="$(newest_upload)"
  [ -z "$row" ] || break
  read -rp "No upload since $since yet. Press Enter to look again. " _ || op_die "no input"
done
key="${row%%|*}"
[[ "$key" =~ $KEY_RE ]] || op_die "the newest upload's object key is not an attachment .orig: '$key'"
echo "Sample: ${row#*|} — $key" >&2
# Anyone may upload meanwhile: nothing is decrypted before a yes.
read -rp "Is that your upload? [y/N] " mine || mine=""
[ "$mine" = y ] || op_die "not the sample — rerun the drill and upload again"
read -rp "Delete it in the app, then press Enter. " _ || op_die "no input"

# The drill proves the copy pasted below; drills.md cycles through them.
read -rp "Which copy of the binary keyring will you paste — password manager, or off-system copy A, B, ...? [password manager] " copy
copy="${copy:-password manager}"

read -rp "B2 read-only recovery key (object-storage-provisioning.md) — keyID: " access_key
read -rsp "B2 read-only recovery key — applicationKey (hidden): " secret_key
echo >&2
# Last: the paste reads to end of input.
op_paste_identity "$OP_WORK/keyring.txt" "the binary keyring from that copy"

verdict=FAILED
# In a subshell: a mismatch is a drill result to record, not an abort.
if ! (op_check_keyring "$OP_WORK/keyring.txt"); then
  verdict="FAILED (keyring)"
elif (cd "$REPO_DIR" &&
  STORAGE_ENDPOINT="$(op_app_env STORAGE_ENDPOINT)" \
  STORAGE_BUCKET="$(op_app_env STORAGE_BUCKET)" \
  STORAGE_REGION="$(op_app_env STORAGE_REGION)" \
  STORAGE_KEY_PREFIX="$(op_app_env STORAGE_KEY_PREFIX)" \
  STORAGE_ACCESS_KEY="$access_key" \
  STORAGE_SECRET_KEY="$secret_key" \
  npx --no-install tsx scripts/binary-key/recover-objects.ts \
    --identity "$OP_WORK/keyring.txt" --since "$since" --key "$key" --out "$OP_WORK/out"); then
  file="$(jq -r --arg k "$key" \
    'map(select(.key == $k and .outcome == "recovered")) | last | .file // empty' \
    "$OP_WORK/out/index.json")"
  if [ -n "$file" ]; then
    file "$OP_WORK/out/$file" >&2
    read -rp "Open $OP_WORK/out/$file — is it the sample you uploaded? [y/N] " same || same=""
    [ "$same" = y ] && verdict=ok
  else
    echo "No recovered version of $key since $since" >&2
  fi
fi
[ -f "$OP_WORK/out/index.json" ] && jq -r '.[] | select(.outcome == "failed") | "failed: \(.key) — \(.error)"' "$OP_WORK/out/index.json" >&2

printf 'Record: %s binary-key drill %s copy="%s" %s (workstation age %s, node %s)\n' \
  "$(date -u +%Y-%m-%d)" "$key" "$copy" "$verdict" "$("$AGE" --version)" "$(node --version)"
[ "$verdict" = ok ]
