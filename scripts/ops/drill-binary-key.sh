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
# Storage endpoint, bucket, region and key prefix are read from the
# running app container over SSH: public, and what the app writes to.

set -euo pipefail

# shellcheck source=scripts/ops/lib/operator.sh
. "$(dirname "$0")/lib/operator.sh"

REPO_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
KEY_RE='^attachments/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+\.orig$'

[ $# -eq 0 ] || { echo "usage: ${0##*/}" >&2; exit 2; }
op_require ssh npx jq file "$AGE" "$KEYGEN"
op_workdir

# The recovery tool looks back from here: upload after this point.
since="$(date -u -d '-2 min' +%FT%TZ)"
cat >&2 <<'TEXT'
1. Now upload a fresh photo or small PDF to the drill project.
2. Copy its object key from the URL path of the storage PUT in the
   browser's network tab, without the bucket segment.
3. Delete the attachment in the app.
TEXT
read -rp "Object key (attachments/<projectId>/<attachmentId>.orig): " key
[[ "$key" =~ $KEY_RE ]] || op_die "not an attachment .orig object key: '$key'"
read -rp "Custody copy used (password manager, copy A, ...): " copy

read -rp "Recovery keyId: " access_key
read -rsp "Recovery applicationKey (hidden): " secret_key
echo >&2
# Last: the paste reads to end of input.
op_paste "$OP_WORK/keyring.txt" "the binary keyring from that custody copy"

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
