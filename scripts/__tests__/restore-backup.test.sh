#!/usr/bin/env bash
#
# Scenario tests for scripts/ops/restore-backup.sh (#1611, AC-368).
#
# What must hold whatever fails: the old database is replaced only after the
# backup, the files that arrived after it and the invoice numbering are in
# place; a wrong secret is refused before the app stops; the operator reads
# what state the server is in. The script runs on a terminal of its own
# (lib/answer-prompts.py), everything remote is a stub
# (lib/operator-stubs.sh).
#
# What the SQL for the numbering and the known files does is checked on a real
# database: src/server/__tests__/restore-backup-sql.test.ts.
#
# Exits 0 when every case matches; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/restore-backup.test.sh

set -u

# shellcheck source=scripts/__tests__/lib/operator-stubs.sh
. "$(dirname "$0")/lib/operator-stubs.sh"

LATER=2026-04-17T10:00:12.345Z
RECOVERY_SECRET=recovery-secret
SWITCH='sql postgres: ALTER DATABASE projekt_manager_restore RENAME TO projekt_manager;'
OUT=home/restore/2026-04-17T02-00-12.345Z

# A server whose newest backup but one is $STAMP. Since then two photos, one
# of them of a project the backup does not know, a storno, and three invoice
# PDFs: 0248 twice, the first from an attempt that was cut off, and 0247, whose
# number the backup already has under another PDF.
stage_restore() {
  local d
  d="$(stage)"
  mkdir "$d/home"
  printf '%s\n' 2026-04-15T02:00:12.345Z 2026-04-16T02:00:12.345Z "$STAMP" "$LATER" >"$d/vps/backups"
  echo '{"projects":{"rowCount":2},"invoices":{"rowCount":3},"attachments":{"rowCount":4}}' >"$d/vps/manifest.json"
  echo '{"projects":2,"invoices":3,"attachments":4}' >"$d/vps/counts.json"
  cat >"$d/vps/known.json" <<'JSON'
{"keys": ["attachments/p1/kept.orig"], "numbers": ["RE-2026-0247"],
 "projects": {"p1": {"number": "P-26/01", "title": "Dachausbau"}}}
JSON
  jq -n '
    def entry($key; $at; $more): {key: $key, versionId: "v\($at)", lastModified: "2026-04-17T0\($at):30:00.000Z", outcome: "recovered"} + $more;
    [entry("attachments/p1/kept.orig"; 1; {file: "files/attachments/p1/kept.jpg"}),
     entry("attachments/p1/new.orig"; 3; {file: "files/attachments/p1/new.jpg"}),
     entry("attachments/p1/new.thumb"; 3; {file: "files/attachments/p1/new.thumb.jpg"}),
     entry("attachments/p9/other.orig"; 4; {file: "files/attachments/p9/other.mp4"}),
     entry("invoices/p1/a.orig"; 5; {file: "files/invoices/p1/RE-2026-0248.pdf", invoiceNumber: "RE-2026-0248"}),
     entry("invoices/p1/b.orig"; 6; {file: "files/invoices/p1/RE-2026-0248 (2).pdf", invoiceNumber: "RE-2026-0248"}),
     entry("invoices/p1/c.orig"; 1; {file: "files/invoices/p1/RE-2026-0247.pdf", invoiceNumber: "RE-2026-0247"}),
     entry("invoices/p1/s.orig"; 5; {file: "files/invoices/p1/ST-2026-0021.pdf", invoiceNumber: "ST-2026-0021"})]
  ' >"$d/vps/index.json"
  # What the operator types, prompt by prompt.
  printf '%s\t%s\n' \
    "Number: " 2 \
    "Paste the binary keyring" "$K1^D" \
    "keyID: " key-id \
    "applicationKey (hidden): " "$RECOVERY_SECRET" \
    "Paste the backup identity" "$IDENTITY^D" \
    "Type RESTORE to go on: " RESTORE >"$d/answers"
  echo "$d"
}

# answer <prompt> <answer>: another answer to one prompt.
answer() {
  local n
  n="$(grep -nF -- "$1" "$d/answers" | cut -d: -f1)"
  sed -i "${n}s/\t.*/\t$2/" "$d/answers"
}

# index <jq filter>: changes what B2 holds.
index() { jq "$1" "$d/vps/index.json" >"$d/index" && mv "$d/index" "$d/vps/index.json"; }

restore() {
  out="$(PATH="$d/bin:$PATH" STUB_DIR="$d" STUB_IMAGE="$IMAGE" STUB_STAMP="$STAMP" \
    HOME="$d/home" TZ=UTC LC_ALL=C XDG_RUNTIME_DIR="$d/run" \
    OP_AGE="$d/bin/age" OP_AGE_KEYGEN="$d/bin/age-keygen" \
    python3 "$REPO_ROOT/scripts/__tests__/lib/answer-prompts.py" "$d/answers" \
    ${SHELL_FIRST:-bash "$OPS/restore-backup.sh"} 2>&1)"
  rc=$?
}

line_of() { grep -nF -- "$1" "$d/calls" | head -n 1 | cut -d: -f1; }
# before <a> <b>: the first call with a comes before the first with b.
before() { [ -n "$(line_of "$1")" ] && [ -n "$(line_of "$2")" ] && [ "$(line_of "$1")" -lt "$(line_of "$2")" ]; }
saved() { (cd "$d/$OUT" && find ./*/ -type f | sort | sed 's|^\./||' | tr '\n' ' '); }
reported() { grep -qF -- "$1" "$d/$OUT/report.txt"; }
stops() { check "stops (exit $rc)" [ "$rc" -ne 0 ]; }
copy_removed() { [ "$(grep '^sql' "$d/calls" | tail -n 1)" == "sql postgres: DROP DATABASE IF EXISTS projekt_manager_restore WITH (FORCE);" ]; }
# eventually <check>: the script outlives a closed window by a moment.
eventually() {
  for _ in $(seq 50); do "$@" && return; sleep 0.1; done
  return 1
}
nothing_changed() {
  stops
  check "the app keeps running" not_called "docker stop"
  check "says that nothing changed" says "Nothing on the server has changed"
  check "leaves no working file" no_work_left
}
# The app is off, the old database whole.
not_replaced() {
  stops
  check "the old database stays" not_called "DROP DATABASE IF EXISTS projekt_manager WITH"
  check "says so, and what to do" says "Stopped before the database was replaced"
  check "removes the copy from the server" copy_removed
  check "and the files from here" [ ! -e "$d/$OUT/files" ]
  check "leaves no working file" no_work_left
}

echo "Case: a restore"
d="$(stage_restore)"
restore
expect_rc 0 "passes"
check "fetches the backup picked from the list" called "fetch /tmp/backup-work-op1 --ts $STAMP"
check "checks it before the app stops" before "docker run --rm --network none" "ssh docker stop"
check "stops the app before it looks for files and numbers" before "ssh docker stop projekt-manager-app-1" "npx since"
check "says what the backup holds before the confirmation" says "2 projects, 3 invoices, 4 files."
check "restores the checked dump" [ "$(cat "$d/restored-dump")" == "plain $STAMP.dump.age" ]
check "into a second database" called "pg_restore --single-transaction --no-owner --no-privileges -U pm -d projekt_manager_restore"
check "recovers from an hour and the pending uploads' lifetime before the backup" called "npx since 2026-04-17T00:45:12Z"
check "moves the numbering past the last number" called "sql projekt_manager_restore: INSERT INTO invoice_sequence (year, kind, next_value) VALUES (2026, 'invoice', 249)"
check "the stornos have a numbering of their own" called "(2026, 'storno', 22)"
check "replaces the database only after that" before "INSERT INTO invoice_sequence" "$SWITCH"
check "drops the old one only then" before "INSERT INTO invoice_sequence" "DROP DATABASE IF EXISTS projekt_manager WITH"
check "saves every file but previews and those the database has" [ "$(saved)" == \
  "duplicates/invoices/p1/RE-2026-0247.pdf duplicates/invoices/p1/RE-2026-0248.pdf invoices/RE-2026-0248.pdf invoices/ST-2026-0021.pdf uploads/P-26_01/new.jpg uploads/unknown-project-p9/other.mp4 " ]
check "of two PDFs with one number, the newer counts" [ "$(cat "$d/$OUT/invoices/RE-2026-0248.pdf")" == "content of files/invoices/p1/RE-2026-0248 (2).pdf" ]
check "the files are the owner's only" [ "$(stat -c %a "$d/$OUT" "$d/$OUT/invoices")" == $'700\n700' ]
check "the report names the invoice, its time and project" reported "invoices/RE-2026-0248.pdf   17.04.2026 06:30   Dachausbau"
check "the report names the photo's project" reported "uploads/P-26_01/new.jpg   17.04.2026 03:30   Dachausbau"
check "the report names the second PDF" reported "duplicates/invoices/p1/RE-2026-0248.pdf   17.04.2026 05:30   Dachausbau"
check "the report names the next numbers" reported "Next invoice numbers: RE-2026-0250, ST-2026-0022"
check "says how to start the app" says "ssh -t hetzner /opt/projekt-manager/scripts/deploy.sh"
for secret in "$K1" "$IDENTITY" "$RECOVERY_SECRET"; do
  check "never shows ${secret:0:16}…" not_says "$secret"
  check "…nor passes it as an argument" not_called "$secret"
done
check "leaves no working file" no_work_left

echo "Case: uploads may stay pending longer"
d="$(stage_restore)"
echo 120 >"$d/vps/env/ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES"
restore
expect_rc 0 "passes"
check "recovers from further back" called "npx since 2026-04-16T23:00:12Z"

echo "Case: the default lifetime of a pending upload is the app's"
default="$(sed -n 's/^DEFAULT_PENDING_TTL_MIN=\([0-9]*\).*/\1/p' "$OPS/restore-backup.sh")"
check "same value" grep -qE "^  orphanReaperTtlMinutes: $default," "$REPO_ROOT/src/config/attachmentConfig.ts"

echo "Case: an invoice PDF without a readable number"
d="$(stage_restore)"
index 'map(if .key == "invoices/p1/b.orig" then del(.invoiceNumber) else . end)'
restore
expect_rc 0 "passes"
check "moves every sequence by the number of PDFs" called "SET next_value = invoice_sequence.next_value + 4"

echo "Case: nothing arrived after the backup"
d="$(stage_restore)"
echo '[]' >"$d/vps/index.json"
restore
expect_rc 0 "passes"
check "replaces the database" called "$SWITCH"
check "the report says so" reported "  none"

echo "Case: the database server does not answer"
d="$(stage_restore)"
SQL_FAIL="SELECT count" restore
nothing_changed
check "says so" says "does not answer"
check "does not claim that the database is gone" not_says "may have no database"

echo "Case: not in the list"
d="$(stage_restore)"
answer "Number: " 5
restore
nothing_changed

echo "Case: no backup listed"
d="$(stage_restore)"
: >"$d/vps/backups"
restore
nothing_changed
check "says where to look" says "Hidden dumps"

echo "Case: the backup storage does not answer"
d="$(stage_restore)"
LIST_FAIL=1 restore
nothing_changed
check "says so" says "the backups cannot be listed"

echo "Case: Docker does not run on this computer"
d="$(stage_restore)"
DOCKER_DOWN=1 restore
nothing_changed
check "says so" says "Docker does not run on this computer"
check "asks for no secret" not_says "Paste"

echo "Case: this computer does not have the server's image"
d="$(stage_restore)"
IMAGE_GONE=here restore
expect_rc 0 "passes"
check "takes it from the registry" called "docker pull --quiet $IMAGE"
check "and not from the server" not_called "docker save"

echo "Case: the registry does not have it either"
d="$(stage_restore)"
IMAGE_GONE=registry restore
expect_rc 0 "passes"
check "takes it from the server" [ "$(cat "$d/loaded-image")" == "the server's image" ]
check "before it asks for anything" before "docker load" "age-keygen"

echo "Case: the backup identity pasted as the binary keyring"
d="$(stage_restore)"
echo "$IDENTITY" | tr 'A-Z' 'a-z' >"$d/vps/env/BACKUP_AGE_RECIPIENT"
answer "Paste the binary keyring" "$IDENTITY^D"
restore
nothing_changed
check "says which one it was" says "holds the backup identity"
check "fetches nothing" not_called "fetch /tmp"

echo "Case: B2 refuses the recovery key"
d="$(stage_restore)"
RECOVER_DOWN=__probe/none restore
nothing_changed
check "says so" says "B2 does not accept this key"
check "fetches nothing" not_called "fetch /tmp"

echo "Case: the binary keyring pasted as the backup identity"
d="$(stage_restore)"
answer "Paste the backup identity" "$K1^D"
restore
nothing_changed
check "says so" says "that is the binary keyring again"
check "fetches nothing" not_called "fetch /tmp"

echo "Case: an identity that does not open the backup"
d="$(stage_restore)"
DECRYPT_FAIL=1 restore
nothing_changed
check "says so" says "The key was rotated after this backup"

echo "Case: the backup is damaged"
d="$(stage_restore)"
VERIFY_FAIL=1 restore
nothing_changed
check "says so" says "the backup did not pass the check"

echo "Case: the check of the backup cannot run"
d="$(stage_restore)"
VERIFY_FAIL=125 restore
nothing_changed
check "does not blame the backup" not_says "did not pass"
check "says so" says "Docker could not run the check"

echo "Case: not confirmed"
d="$(stage_restore)"
answer "Type RESTORE to go on: " yes
restore
nothing_changed

echo "Case: a container is missing on the server"
d="$(stage_restore)"
sed -i /caddy/d "$d/vps/containers"
restore
expect_rc 0 "passes"
check "stops the app" called "ssh docker stop projekt-manager-app-1"
check "and the backups" called "ssh docker stop projekt-manager-backup-1"

echo "Case: the connection breaks as the app stops"
d="$(stage_restore)"
STOP_FAIL=1 restore
stops
check "does not claim that the app is off" says "The app may be off"

echo "Case: the restore breaks off on a server without a database"
d="$(stage_restore)"
OLD_DB=0 RESTORE_FAIL=1 restore
stops
check "does not offer the old one" not_says "old database"
check "warns against starting the app" says "do not start the app"

echo "Case: the restore breaks off"
d="$(stage_restore)"
RESTORE_FAIL=1 restore
not_replaced

echo "Case: rows are missing after the restore"
d="$(stage_restore)"
echo '{"projects":2,"invoices":2,"attachments":4}' >"$d/vps/counts.json"
restore
not_replaced
check "names the table" says "rows are missing after the restore in: invoices"

echo "Case: B2 cannot be reached for the files"
d="$(stage_restore)"
RECOVER_DOWN=all restore
not_replaced

echo "Case: the numbering cannot be moved"
d="$(stage_restore)"
SQL_FAIL="INSERT INTO invoice_sequence" restore
not_replaced

echo "Case: a file cannot be read"
stage_unreadable() {
  d="$(stage_restore)"
  index 'map(if .key == "'"$1"'" then del(.file) + {outcome: "failed", error: "no identity matched"} else . end)'
  printf 'Type LOST to go on without them: \t%s\n' "$2" >>"$d/answers"
}
stage_unreadable attachments/p1/new.orig no
restore
not_replaced
check "names it" says "attachments/p1/new.orig: no identity matched"
stage_unreadable attachments/p1/new.orig LOST
restore
expect_rc 0 "goes on when told to"
check "replaces the database" called "$SWITCH"
check "the report names the file" reported "attachments/p1/new.orig"

echo "Case: the newer of two PDFs with one number cannot be read"
stage_unreadable invoices/p1/b.orig LOST
restore
expect_rc 0 "passes"
check "the older one counts" [ "$(cat "$d/$OUT/invoices/RE-2026-0248.pdf")" == "content of files/invoices/p1/RE-2026-0248.pdf" ]

echo "Case: the only PDF of the last number cannot be read"
stage_unreadable invoices/p1/s.orig LOST
restore
expect_rc 0 "passes"
check "its number is still not given out again" called "(2026, 'storno', 22)"
check "the report names it" reported "ST-2026-0021"

echo "Case: two versions of an upload, the newer cannot be read"
stage_unreadable none LOST
index '. + [.[] | select(.key == "attachments/p1/new.orig") | del(.file) + {versionId: "v9", lastModified: "2026-04-17T09:30:00.000Z", outcome: "failed", error: "damaged"}]'
restore
expect_rc 0 "passes"
check "the older one counts" [ -f "$d/$OUT/uploads/P-26_01/new.jpg" ]

echo "Case: a project title with control characters"
d="$(stage_restore)"
jq '.projects.p1.title = "Dach\u001b[2Jausbau"' "$d/vps/known.json" >"$d/known" && mv "$d/known" "$d/vps/known.json"
restore
expect_rc 0 "passes"
check "they do not reach the terminal" says "Dach[2Jausbau"

echo "Case: the keyring pasted at the wrong prompt (#1617)"
d="$(stage_restore)"
# As age-keygen writes it, with more keys than the terminal passes on at once (4 KB).
key="# public key: age1pq1$(printf 'q%.0s' {1..1950})\\n$K1\\n"
printf '%s\t%s\n' \
  "$ " "bash $OPS/restore-backup.sh" \
  "Number: " "$key$key$key$key$IDENTITY" \
  "$ " exit >"$d/answers"
SHELL_FIRST="bash --norc -i" restore
nothing_changed
check "the shell runs none of it" not_says "command not found"

echo "Case: the window is closed"
for prompt in "Type RESTORE to go on: " "Type LOST to go on without them: "; do
  stage_unreadable attachments/p1/new.orig LOST
  answer "$prompt" "^W"
  # As the operator runs it: from a shell, which passes the hangup on.
  sed -i "1i $ \tbash $OPS/restore-backup.sh" "$d/answers"
  SHELL_FIRST="bash --norc -i" restore
  expect_rc 129 "at '$prompt'"
  check "leaves no working file" eventually no_work_left
done
check "removes the copy from the server" eventually copy_removed
check "and the files from here" [ ! -e "$d/$OUT/files" ]

echo "Case: the switch fails halfway"
d="$(stage_restore)"
SQL_FAIL="RENAME TO" restore
stops
check "warns against starting the app" says "do not start the app"
check "the files are saved" [ -f "$d/$OUT/invoices/RE-2026-0248.pdf" ]

echo "Case: the report cannot be written, on a server that had no database"
d="$(stage_restore)"
mkdir -p "$d/$OUT/report.txt"
OLD_DB=0 restore
stops
check "says that the database is restored" says "The database is restored, only the report is missing"
check "does not warn against starting the app" not_says "do not start the app"

echo "Case: a second run after a failure"
d="$(stage_restore)"
RECOVER_DOWN=all restore
restore
expect_rc 0 "passes"
check "with the same files" [ "$(cat "$d/$OUT/invoices/RE-2026-0248.pdf")" == "content of files/invoices/p1/RE-2026-0248 (2).pdf" ]

echo
echo "Result: $pass passed, $fail failed"
if ((fail > 0)); then
  printf '  - %s\n' "${failures[@]}"
  exit 1
fi
