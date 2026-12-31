#!/usr/bin/env bash
#
# Replaces the database on the VPS with a backup (docs/ops/backup/recovery.md).
#
#   scripts/ops/restore-backup.sh
#
# 1. The operator picks the backup and pastes the three secrets; each is
#    checked at once.
# 2. The backup is fetched, decrypted and checked here (lib/backup.sh).
# 3. After a typed confirmation the app stops, and the backup goes into a
#    second database next to the old one.
# 4. Files that arrived after the backup are saved to ~/restore: the app hides
#    every file its database does not know (AC-368).
# 5. The invoice numbering moves past every number given out since (AC-368).
# 6. The second database takes the place of the old one.
#
# The old database is untouched until 6, and what the app could start on is at
# no time a backup without 4 and 5. After a failure: run it again.

set -euo pipefail

# shellcheck source=scripts/ops/lib/operator.sh
. "$(dirname "$0")/lib/operator.sh"
# shellcheck source=scripts/ops/lib/backup.sh
. "$(dirname "$0")/lib/backup.sh"

LIB="$(cd "$(dirname "$0")/lib" && pwd)"
CADDY_CONTAINER="projekt-manager-caddy-1"
DB_CONTAINER="projekt-manager-db-1"
DB="projekt_manager"
NEW_DB="projekt_manager_restore"
DEPLOY="ssh -t $SSH_TARGET /opt/projekt-manager/scripts/deploy.sh"

# Files are recovered from some time before the backup on: an object is written
# before its row commits, and the app deletes a row that is still pending in
# the backup, with its files, once it is this old.
WRITE_MARGIN_S=3600
DEFAULT_PENDING_TTL_MIN=15 # ATTACHMENT_CONFIG.orphanReaperTtlMinutes

[ $# -eq 0 ] || { echo "usage: ${0##*/}" >&2; exit 2; }

step() { printf '\n== %s\n' "$*" >&2; }
local_time() { date -d "$1" '+%a %d.%m.%Y %H:%M'; }

# sql <database>: runs the statements on stdin, prints bare rows.
sql() {
  op_ssh_upload "docker exec -i $DB_CONTAINER psql -U pm -d $1 -v ON_ERROR_STOP=1 -qtA"
}

server="untouched"
has_db=1 # one the app may start on; empty when unknown
finish() {
  local rc=$1
  set +e # with the terminal gone, every message fails
  op_cleanup
  [ "$rc" -ne 0 ] || return 0
  {
    case "$server" in
      untouched) echo "Stopped. Nothing on the server has changed." ;;
      stopped)
        echo "Stopped before the database was replaced. The app may be off. Run this script again."
        [ "${has_db:-1}" -eq 0 ] || echo "Or start the app on its old database: $DEPLOY"
        # Copies of the company's data; the next run makes its own.
        rm -rf "${out:?}/files" "$out/index.json"
        drop_copy || echo "The server keeps a copy of the backup until the next run: database $NEW_DB."
        ;;
      replacing) echo "Stopped while the database was being replaced. Run this script again." ;;
      replaced) echo "The database is restored, only the report is missing. The files are in $out" ;;
    esac
    [ "${has_db:-1}" -eq 1 ] || echo "The server may have no database: do not start the app before this script has passed."
  } >&2
}

drop_copy() {
  sql postgres <<<"SET client_min_messages = warning;
DROP DATABASE IF EXISTS $NEW_DB WITH (FORCE);"
}

op_require ssh docker npx jq "$AGE" "$KEYGEN"
op_workdir
op_on_exit finish
has_db="$(sql postgres <<<"SELECT count(*) FROM pg_database WHERE datname = '$DB'")" ||
  op_die "the database server in $DB_CONTAINER does not answer"

# --- 1. What to restore, and the secrets --------------------------------------

step "Which backup"
# Stopped by an earlier run of this script.
op_ssh docker start "$BACKUP_CONTAINER" >/dev/null || op_die "$BACKUP_CONTAINER does not start"
image="$(op_backup_image)"
op_backup_get_image "$image"
listed="$(op_backup_list)" || op_die "the backups cannot be listed: does the backup storage answer?"
mapfile -t stamps < <(grep -E "$BACKUP_STAMP_RE" <<<"$listed" | sort -r)
[ "${#stamps[@]}" -gt 0 ] || op_die "no backup is listed — see recovery.md § Hidden dumps"
for ((i = ${#stamps[@]}; i > 0; i--)); do
  printf '%4d  %s\n' "$i" "$(local_time "${stamps[i - 1]}")" >&2
done
echo "Take the newest from before the incident. On a new server, the newest ones are of its empty database." >&2
read -rp "Number: " pick || op_die "no input"
if [[ ! "$pick" =~ ^[1-9][0-9]{0,3}$ ]] || [ "$pick" -gt "${#stamps[@]}" ]; then
  op_die "'$pick' is not in the list"
fi
stamp="${stamps[pick - 1]}"

step "Secret 1 of 3: the binary keyring, which opens photos and invoices"
op_paste_identity "$OP_WORK/keyring.txt" "the binary keyring"
op_check_keyring "$OP_WORK/keyring.txt"

step "Secret 2 of 3: the B2 recovery key, which reads the files in B2"
op_ask_recovery_key
# Finds nothing, but only with a valid key.
answer="$(op_recover_objects --identity "$OP_WORK/keyring.txt" --since "$(date -u +%FT%TZ)" \
  --key __probe/none --out "$OP_WORK/key-check" 2>&1)" ||
  op_die "B2 does not accept this key for the app's bucket: $answer"
echo "B2 accepts the key." >&2

step "Secret 3 of 3: the backup identity, which opens the backup"
op_paste_identity "$OP_WORK/identity.txt" "the backup identity"
! op_same_keys "$OP_WORK/identity.txt" "$OP_WORK/keyring.txt" ||
  op_die "that is the binary keyring again, not the backup identity"

# --- 2. The backup, on this computer --------------------------------------------

step "Fetching and checking the backup of $(local_time "$stamp")"
op_backup_fetch "$stamp" || op_die "the backup could not be fetched"
op_backup_decrypt "$OP_WORK/identity.txt" ||
  op_die "the backup was not decrypted. 'no identity matched'? The key was rotated after this backup: paste the retired identity (rotation.md)"
rc=0
op_backup_verify "$image" || rc=$?
case "$rc" in
  0) ;;
  1) op_die "the backup did not pass the check: see the line above and docs/ops/backup/recovery.md" ;;
  *) op_die "Docker could not run the check (exit $rc)" ;;
esac

contents="$(jq -r '"\(.projects.rowCount) projects, \(.invoices.rowCount) invoices, \(.attachments.rowCount) files"' "$OP_WORK/manifest.json")"
out="$HOME/restore/${stamp//:/-}"

step "Ready"
cat >&2 <<TEXT
This replaces the database on '$SSH_TARGET' with the backup of $(local_time "$stamp"):
$contents.

Whatever was entered after that is lost. Files uploaded and invoices issued after it are
saved to $out
The app is then off until you start it at the end.
TEXT
read -rp "Type RESTORE to go on: " answer || answer=""
[ "$answer" = RESTORE ] || op_die "not confirmed"

# --- 3. The backup, next to the old database ------------------------------------

step "Stopping the app"
server=stopped
running="$(op_ssh docker ps --format "'{{.Names}}'")"
for container in "$APP_CONTAINER" "$CADDY_CONTAINER" "$BACKUP_CONTAINER"; do
  if grep -qxF -- "$container" <<<"$running"; then op_ssh docker stop "$container" >/dev/null; fi
done

step "Sending the backup to the server"
drop_copy
sql postgres <<<"CREATE DATABASE $NEW_DB;"
dd if="$OP_WORK/dump" bs=1M status=progress |
  op_ssh_upload "docker exec -i $DB_CONTAINER pg_restore --single-transaction --no-owner --no-privileges -U pm -d $NEW_DB"

counts="$(
  sql "$NEW_DB" <<'SQL'
SELECT json_object_agg(table_name, (xpath('/row/n/text()', query_to_xml(
  format('SELECT count(*) AS n FROM public.%I', table_name), false, true, '')))[1]::text::bigint)
FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';
SQL
)"
wrong="$(jq -r --argjson db "$counts" 'to_entries[] | select(.value.rowCount != $db[.key]) | .key' "$OP_WORK/manifest.json")"
[ -z "$wrong" ] || op_die "rows are missing after the restore in: $wrong"
echo "Every table has as many rows as the backup." >&2

# --- 4. Files that arrived after the backup -------------------------------------

step "Saving the files that arrived after the backup"
ttl="$(op_app_env ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES)"
cutoff="$(date -u -d "@$(($(date -d "$stamp" +%s) - WRITE_MARGIN_S - ${ttl:-$DEFAULT_PENDING_TTL_MIN} * 60))" +%FT%TZ)"
mkdir -p "$out"
rm -rf "$out/files" "$out/index.json" # of an earlier run
rc=0
op_recover_objects --identity "$OP_WORK/keyring.txt" --since "$cutoff" --out "$out" || rc=$?
rm -f "$OP_WORK/keyring.txt"
if [ "$rc" -gt 1 ] || [ ! -f "$out/index.json" ]; then
  op_die "the files could not be read from B2"
fi

sql "$NEW_DB" <"$LIB/restored-known.sql" >"$OP_WORK/known.json"
jq --slurpfile db "$OP_WORK/known.json" -f "$LIB/restored-files.jq" "$out/index.json" >"$OP_WORK/files.json"

unreadable="$(jq -r '.[] | select(.verdict == "unreadable") | "  \(.invoiceNumber // .key): \(.error)"' "$OP_WORK/files.json")"
if [ -n "$unreadable" ]; then
  printf 'These files arrived after the backup and cannot be read:\n%s\n' "$unreadable" >&2
  echo "If the connection broke, run the script again. If you go on, they are lost: record them." >&2
  read -rp "Type LOST to go on without them: " answer || answer=""
  [ "$answer" = LOST ] || op_die "not confirmed"
fi

# --- 5. The invoice numbering -----------------------------------------------------

step "Moving the invoice numbering past the numbers already given out"
jq -r --argjson year "${cutoff:0:4}" -f "$LIB/invoice-numbering.jq" "$out/index.json" | sql "$NEW_DB"
next="$(
  sql "$NEW_DB" <<'SQL'
SELECT string_agg(format('%s-%s-%s', CASE kind WHEN 'invoice' THEN 'RE' ELSE 'ST' END, year,
  lpad(next_value::text, greatest(4, length(next_value::text)), '0')), ', ' ORDER BY year, kind)
FROM invoice_sequence;
SQL
)"

# What stays in files/ is in the database, or a preview.
jq -r '.[] | select(.to) | "\(.file)\t\(.to)"' "$OP_WORK/files.json" |
  while IFS=$'\t' read -r from to; do
    mkdir -p "$(dirname "$out/$to")"
    mv "$out/$from" "$out/$to"
  done
rm -rf "$out/files"
jq 'map(if .to then .file = .to else del(.file) end | del(.to))' "$OP_WORK/files.json" >"$out/index.json"

# --- 6. The switch ------------------------------------------------------------------

step "Replacing the database"
server=replacing has_db=0
sql postgres <<SQL
SET client_min_messages = warning;
DROP DATABASE IF EXISTS $DB WITH (FORCE);
ALTER DATABASE $NEW_DB RENAME TO $DB;
SQL
server=replaced has_db=1

files_of() {
  jq -r --arg v "$1" 'sort_by(.file, .invoiceNumber)[] | select(.verdict == $v)
    | "  \(.file // .invoiceNumber // .key)   \(.lastModified[:19] + "Z" | fromdate | strflocaltime("%d.%m.%Y %H:%M"))   \(.project)"' "$out/index.json"
}
section() {
  local files
  files="$(files_of "$1")"
  printf '\n%s\n%s\n' "$2" "${files:-  none}"
}
{
  printf 'Restored on %s: the backup of %s\n' "$(date '+%d.%m.%Y %H:%M')" "$(local_time "$stamp")"
  printf '%s\nNext invoice numbers: %s\n' "$contents" "${next:-the first ones}"
  section invoice "Invoices issued after the backup. Give them to the company for its records: the app does not know them."
  section upload "Files uploaded after the backup. Upload them again in the app:"
  section unreadable "Lost, could not be read:"
  section duplicate "Second PDFs of an invoice number and second versions of a file, from attempts that were cut off:"
} | tee "$out/report.txt"

step "The database is restored. This report and the files are in $out"
echo "Now start the app. It asks for the secrets passphrase, the binary keyring and the backup identity:" >&2
echo "  $DEPLOY" >&2
