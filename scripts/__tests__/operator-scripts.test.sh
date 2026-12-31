#!/usr/bin/env bash
#
# Scenario tests for the operator scripts in scripts/ops (#1241):
# drill-backup.sh, drill-binary-key.sh, rotate-binary-key.sh,
# edit-secrets.sh and their shared lib/operator.sh. restore-backup.sh has a
# file of its own. Stubs: lib/operator-stubs.sh.
#
# What can go wrong without a network: a secret printed, a working file
# left behind, the wrong secrets.env line changed, a keyring difference
# missed, an unchecked value sent to the remote shell.
#
# The real end-to-end check is the staging rehearsal: these cases run
# nothing remote.
#
# Exits 0 when every case matches; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/operator-scripts.test.sh

set -u

# shellcheck source=scripts/__tests__/lib/operator-stubs.sh
. "$(dirname "$0")/lib/operator-stubs.sh"

# --- drill-backup.sh ----------------------------------------------------

echo "Case: drill-backup, newest backup verifies"
d="$(stage)"
echo "$IDENTITY" >"$d/stdin"
run "$d" drill-backup.sh
expect_rc 0 "passes"
check "verify runs without network" called "docker run --rm --network none"
check "verify restores the decrypted dump" [ "$(cat "$d/verified-dump")" == "plain $STAMP.dump.age" ]
check "the remote fetch directory is removed" called "ssh docker exec projekt-manager-backup-1 rm -rf /tmp/backup-work-op1"
check "prints the record line" says "backup drill $STAMP ok (workstation age v1.4.0, image sha-abc)"
check "never prints the identity" not_says "$IDENTITY"
check "leaves no working file" no_work_left

echo "Case: drill-backup, --ts names the backup"
d="$(stage)"
echo "$IDENTITY" >"$d/stdin"
run "$d" drill-backup.sh --ts "$STAMP"
expect_rc 0 "passes"
check "fetch gets --ts" called "node /app/dist/server/backup-runner.js fetch /tmp/backup-work-op1 --ts $STAMP"

echo "Case: drill-backup, --ts that is not a timestamp"
for ts in '2026-04-17' "$STAMP;rm -rf /" "x/$STAMP"; do
  d="$(stage)"
  : >"$d/stdin"
  run "$d" drill-backup.sh --ts "$ts"
  expect_rc 1 "refuses '$ts'"
  check "before any remote call" not_called "ssh "
done

echo "Case: drill-backup, mismatch"
d="$(stage)"
echo "$IDENTITY" >"$d/stdin"
VERIFY_FAIL=1 run "$d" drill-backup.sh
expect_rc 1 "fails"
check "records FAILED" says "backup drill $STAMP FAILED (verify)"
check "shows the reason" says "mismatch on projects"
check "leaves no working file" no_work_left

echo "Case: drill-backup, fetch fails"
d="$(stage)"
echo "$IDENTITY" >"$d/stdin"
FETCH_FAIL=1 run "$d" drill-backup.sh
expect_rc 1 "fails"
check "says so" says "fetch failed"
check "records FAILED" says "backup drill - FAILED (fetch)"
check "still removes the remote directory" called "rm -rf /tmp/backup-work-op1"
check "asks for no identity" not_says "Paste"
check "leaves no working file" no_work_left

echo "Case: drill-backup, the fetched pair cannot be copied"
d="$(stage)"
echo "$IDENTITY" >"$d/stdin"
COPY_FAIL=1 run "$d" drill-backup.sh
expect_rc 1 "fails"
check "records FAILED" says "backup drill $STAMP FAILED (fetch)"
check "still removes the remote directory" called "rm -rf /tmp/backup-work-op1"
check "leaves no working file" no_work_left

echo "Case: drill-backup, wrong identity"
d="$(stage)"
echo "$IDENTITY" >"$d/stdin"
DECRYPT_FAIL=1 run "$d" drill-backup.sh
expect_rc 1 "fails"
check "runs no verify" not_called "docker run"
check "records FAILED" says "backup drill $STAMP FAILED (decrypt)"
check "leaves no working file" no_work_left

echo "Case: drill-backup, a recipient pasted as the identity"
d="$(stage)"
echo "age1pq1backup" >"$d/stdin"
run "$d" drill-backup.sh
expect_rc 1 "refuses"
check "says what was pasted" says "age1... lines are the public recipients"
check "runs no decrypt" not_called "age -d"
check "leaves no working file" no_work_left

echo "Case: drill-backup, unexpected remote directory"
d="$(stage)"
echo "$IDENTITY" >"$d/stdin"
BAD_REMOTE=1 run "$d" drill-backup.sh
expect_rc 1 "refuses"
check "sends it nowhere" not_called "fetch"

# --- keyring comparison (lib) -------------------------------------------

keyring_check() {
  out="$(PATH="$d/bin:$PATH" STUB_DIR="$d" OP_AGE_KEYGEN="$d/bin/age-keygen" bash -c '
    . "$1/lib/operator.sh"
    op_check_keyring "$2"' _ "$OPS" "$d/keyring" 2>&1 </dev/null)"
  rc=$?
}

echo "Case: keyring = deployed active + retired"
d="$(stage)"
echo "$R2" >"$d/vps/env/BINARY_AGE_RECIPIENT"
echo " $R1 " >"$d/vps/env/BINARY_AGE_RETIRED_RECIPIENTS"
printf '%s\n%s\n' "$K1" "$K2" >"$d/keyring"
keyring_check
expect_rc 0 "matches"

echo "Case: keyring misses the retired key"
d="$(stage)"
echo "$R2" >"$d/vps/env/BINARY_AGE_RECIPIENT"
echo "$R1" >"$d/vps/env/BINARY_AGE_RETIRED_RECIPIENTS"
echo "$K2" >"$d/keyring"
keyring_check
expect_rc 1 "refused"
check "names the missing recipient" says "missing:  $R1"

echo "Case: keyring holds a key that is not deployed"
d="$(stage)"
printf '%s\n%s\n' "$K1" "$K2" >"$d/keyring"
keyring_check
expect_rc 1 "refused"
check "names the extra recipient" says "unlisted: $R2"
check "never prints a key" not_says "AGE-SECRET-KEY"

echo "Case: the backup identity pasted as the keyring"
d="$(stage)"
echo "$IDENTITY" | tr 'A-Z' 'a-z' >"$d/vps/env/BACKUP_AGE_RECIPIENT"
echo "$IDENTITY" >"$d/keyring"
keyring_check
expect_rc 1 "refused"
check "says which identity it was" says "holds the backup identity"

echo "Case: a long recipient is shortened"
d="$(stage)"
printf 'AGE-SECRET-KEY-PQ-1%090d\n' 0 >"$d/keyring"
keyring_check
expect_rc 1 "refused"
check "shows its start" says "unlisted: age-secret-key-pq-100000000000..."
check "not the whole of it" not_says "$(printf '%090d' 0)"
check "a short one stays whole" says "missing:  $R1"

echo "Case: SSH fails while reading the deployed recipients"
d="$(stage)"
echo "$K1" >"$d/keyring"
SSH_DOWN=1 keyring_check
expect_rc 1 "refused, not taken as no retired keys"
check "says so" says "cannot read BINARY_AGE_RECIPIENT"

echo "Case: the deployed recipients cannot be read"
d="$(stage)"
rm "$d/vps/env/BINARY_AGE_RECIPIENT"
echo "$K1" >"$d/keyring"
keyring_check
expect_rc 1 "refused"
check "says so" says "cannot read the deployed recipients"

# --- drill-binary-key.sh ------------------------------------------------

KEY="attachments/p-1/a-1.orig"
# stage_upload: a staged VPS whose newest upload since the drill began is
# the sample.
stage_upload() {
  local d
  d="$(stage)"
  echo "$KEY|sample.pdf" >"$d/vps/newest"
  echo "$d"
}

echo "Case: drill-binary-key, sample recovered, not confirmed"
# The paste reads to end of input, so piped input cannot answer "is it
# the sample you uploaded": the case covers the default, no.
d="$(stage_upload)"
echo "bucket-1" >"$d/vps/env/STORAGE_BUCKET"
printf '\ny\n\ncopy A\nkey-id\nrecovery-secret\n%s\n' "$K1" >"$d/stdin"
run "$d" drill-binary-key.sh
expect_rc 1 "not passed"
check "names the sample it found" says "Sample: sample.pdf — $KEY"
check "looks only at completed uploads since the start, newest first" \
  called "created_at >= '20"
check "…excluding pending rows" called "status <> 'pending' ORDER BY created_at DESC LIMIT 1"
check "runs the recovery tool for the one key" called "--key $KEY"
check "storage values come from the app container" called "npx env STORAGE_BUCKET=bucket-1"
check "the secret reaches the tool" called "npx env STORAGE_SECRET_KEY set"
check "shows the file type" says "PDF document"
check "never prints the secret" not_says "recovery-secret"
check "never prints a key" not_says "$K1"
check "without a yes, records FAILED" says "binary-key drill $KEY copy=\"copy A\" FAILED"
check "leaves no working file" no_work_left

echo "Case: drill-binary-key, recovery fails"
d="$(stage_upload)"
printf '\ny\n\ncopy A\nkey-id\nrecovery-secret\n%s\n' "$K1" >"$d/stdin"
RECOVER_FAIL=1 run "$d" drill-binary-key.sh
expect_rc 1 "fails"
check "shows the index error" says "failed: $KEY — no identity matched"
check "records FAILED" says "FAILED"
check "leaves no working file" no_work_left

echo "Case: drill-binary-key, the newest upload is not an .orig"
d="$(stage)"
echo "attachments/p-1/a-1.thumb|sample.jpg" >"$d/vps/newest"
printf '\n' >"$d/stdin"
run "$d" drill-binary-key.sh
expect_rc 1 "refuses"
check "runs no recovery" not_called "npx"

echo "Case: drill-binary-key, the sample found is not the operator's"
d="$(stage_upload)"
printf '\nn\n' >"$d/stdin"
run "$d" drill-binary-key.sh
expect_rc 1 "stops"
check "says to rerun" says "not the sample"
check "runs no recovery" not_called "npx"

echo "Case: drill-binary-key, the lookup fails"
d="$(stage_upload)"
printf '\n\n\n' >"$d/stdin"
SSH_DOWN=1 run "$d" drill-binary-key.sh
expect_rc 1 "fails, not an endless wait"
check "says so" says "cannot read the newest attachment"
check "looks once" test "$(grep -c "psql" "$d/calls")" -eq 1

echo "Case: drill-binary-key, nothing uploaded"
d="$(stage)"
printf '\n\n' >"$d/stdin"
run "$d" drill-binary-key.sh
expect_rc 1 "stops at the end of input"
# read -p prompts only on a terminal: count the lookups instead.
check "looks again after each Enter" test "$(grep -c "psql" "$d/calls")" -eq 2
check "runs no recovery" not_called "npx"
check "leaves no working file" no_work_left

echo "Case: drill-binary-key, the copy label defaults to the password manager"
d="$(stage_upload)"
printf '\ny\n\n\nkey-id\nrecovery-secret\n%s\n' "$K1" >"$d/stdin"
run "$d" drill-binary-key.sh
check "records it" says "copy=\"password manager\""

echo "Case: drill-binary-key, the recipients pasted instead of the keyring"
d="$(stage_upload)"
printf '\ny\n\ncopy A\nkey-id\nrecovery-secret\nage1one\nage1two\n' >"$d/stdin"
run "$d" drill-binary-key.sh
expect_rc 1 "refuses"
check "says what was pasted" says "age1... lines are the public recipients"
check "runs no recovery" not_called "npx"
check "leaves no working file" no_work_left

echo "Case: drill-binary-key, SSH fails reading only the retired recipients"
d="$(stage_upload)"
echo "$R2" >"$d/vps/env/BINARY_AGE_RECIPIENT"
echo "$R1" >"$d/vps/env/BINARY_AGE_RETIRED_RECIPIENTS"
printf '\ny\n\ncopy A\nkey-id\nrecovery-secret\n%s\n' "$K2" >"$d/stdin"
SSH_DOWN_FOR=BINARY_AGE_RETIRED_RECIPIENTS run "$d" drill-binary-key.sh
expect_rc 1 "fails, not a pass on the active key alone"
check "runs no recovery" not_called "npx"
check "records FAILED" says "FAILED (keyring)"

echo "Case: drill-binary-key, keyring mismatch"
d="$(stage_upload)"
printf '\ny\n\ncopy A\nkey-id\nrecovery-secret\n%s\n' "$K2" >"$d/stdin"
run "$d" drill-binary-key.sh
expect_rc 1 "fails"
check "runs no recovery" not_called "npx"
check "records FAILED" says "binary-key drill $KEY copy=\"copy A\" FAILED (keyring)"
check "leaves no working file" no_work_left

# --- rotate-binary-key.sh -----------------------------------------------

echo "Case: rotate-binary-key, pasted keyring is not the deployed one"
d="$(stage)"
echo "$K2" >"$d/stdin"
run "$d" rotate-binary-key.sh
expect_rc 1 "refuses"
check "mints nothing" not_called "age-keygen -pq"
check "secrets untouched" not_called "secrets.env.age.new"
check "leaves no working file" no_work_left

echo "Case: rotate-binary-key, recipients pasted as the current keyring"
d="$(stage)"
printf 'age1one\nage1two\n' >"$d/stdin"
run "$d" rotate-binary-key.sh
expect_rc 1 "refuses"
check "says what was pasted" says "age1... lines are the public recipients"
check "mints nothing" not_called "age-keygen -pq"

echo "Case: rotation's saved-entry check"
d="$(stage)"
printf '%s\n%s\n' "$K2" "$K1" >"$d/next"
printf '%s\n%s\n' "$K1" "$K2" >"$d/same"
echo "$K2" >"$d/short"
same_keys() {
  PATH="$d/bin:$PATH" STUB_DIR="$d" OP_AGE_KEYGEN="$d/bin/age-keygen" bash -c '
    . "$1/lib/operator.sh"
    op_same_keys "$2" "$3"' _ "$OPS" "$1" "$2" </dev/null
}
check "order does not matter" same_keys "$d/same" "$d/next"
if same_keys "$d/short" "$d/next"; then ko "a missing key is a difference"; else ok "a missing key is a difference"; fi

echo "Case: rotation's recipient values"
d="$(stage)"
echo AGE-SECRET-KEY-PQ-1NEWKEY >"$d/new"
printf '%s\n%s\n' "$K2" "$K1" >"$d/current"
out="$(PATH="$d/bin:$PATH" STUB_DIR="$d" OP_AGE_KEYGEN="$d/bin/age-keygen" bash -c '
  . "$1/lib/operator.sh"
  op_rotation_values "$2" "$3"' _ "$OPS" "$d/new" "$d/current" </dev/null)"
check "the new key becomes active, every current one retired" [ "$out" == "BINARY_AGE_RECIPIENT=age-secret-key-pq-1newkey
BINARY_AGE_RETIRED_RECIPIENTS=$R2,$R1" ]

# --- edit-secrets.sh ----------------------------------------------------

echo "Case: edit-secrets --set an existing value"
d="$(stage)"
: >"$d/stdin"
run "$d" edit-secrets.sh --set BACKUP_AGE_RECIPIENT=age1pq1new
expect_rc 0 "accepted"
check "changes that line" bash -c "grep -qxF \"BACKUP_AGE_RECIPIENT='age1pq1new'\" '$d/vps/secrets.env.age'"
check "leaves the others byte for byte" [ "$(secrets | grep -v ^BACKUP_AGE_RECIPIENT)" == "$(grep -v ^BACKUP_AGE_RECIPIENT "$d/vps/secrets.env.age.prev")" ]
check "keeps the previous file" bash -c "grep -qxF \"BACKUP_AGE_RECIPIENT='age1pq1old'\" '$d/vps/secrets.env.age.prev'"
check "names the key" says "Changed: BACKUP_AGE_RECIPIENT"
check "prints no secret value" not_says "pg-secret"
check "leaves no working file" no_work_left

echo "Case: edit-secrets --set a new key"
d="$(stage)"
: >"$d/stdin"
run "$d" edit-secrets.sh --set BINARY_AGE_RETIRED_RECIPIENTS=age1a,age1b
expect_rc 0 "accepted"
check "appends it" [ "$(secrets | tail -n1)" == "BINARY_AGE_RETIRED_RECIPIENTS='age1a,age1b'" ]
check "keeps the rest" [ "$(secrets | wc -l)" == 5 ]

echo "Case: edit-secrets --set the current value"
d="$(stage)"
: >"$d/stdin"
run "$d" edit-secrets.sh --set BACKUP_AGE_RECIPIENT=age1pq1old
expect_rc 0 "accepted"
check "says no change" says "No change; nothing uploaded"
check "uploads nothing" not_called "secrets.env.age.new"

echo "Case: edit-secrets --set a value the file cannot hold"
for kv in "BACKUP_AGE_RECIPIENT=it's" "lower=x" "BACKUP_AGE_RECIPIENT"; do
  d="$(stage)"
  : >"$d/stdin"
  run "$d" edit-secrets.sh --set "$kv"
  check "refuses '$kv'" [ "$rc" != 0 ]
  check "before any remote call" not_called "ssh "
done

echo "Case: edit-secrets in the editor"
d="$(stage)"
: >"$d/stdin"
VIM_SED="s/^BACKUP_STORAGE_SECRET_KEY=.*/BACKUP_STORAGE_SECRET_KEY='bs-new'/" run "$d" edit-secrets.sh
expect_rc 0 "accepted"
check "vim without swap, viminfo or vimrc" called "vim --clean -n"
check "names the key" says "Changed: BACKUP_STORAGE_SECRET_KEY"
check "prints neither value" bash -c "! grep -qE 'bs-secret|bs-new' <<<\"\$1\"" _ "$out"
check "installed" bash -c "grep -qxF \"BACKUP_STORAGE_SECRET_KEY='bs-new'\" '$d/vps/secrets.env.age'"

echo "Case: edit-secrets in the editor, a value with a quote"
d="$(stage)"
: >"$d/stdin"
VIM_SED="s/^BACKUP_STORAGE_SECRET_KEY=.*/BACKUP_STORAGE_SECRET_KEY='ab'cd'/" run "$d" edit-secrets.sh
expect_rc 1 "refused"
check "uploads nothing" not_called "secrets.env.age.new"
check "prints no value" not_says "ab'cd"

echo "Case: edit-secrets in the editor, an edit to no KEY= line"
d="$(stage)"
: >"$d/stdin"
VIM_SED='1i # rotated 2026-12' run "$d" edit-secrets.sh
expect_rc 0 "accepted"
check "still uploaded" called "secrets.env.age.new"

echo "Case: edit-secrets, re-encrypted with another passphrase"
d="$(stage)"
: >"$d/stdin"
ENCRYPT_EMPTY=1 run "$d" edit-secrets.sh --set BACKUP_AGE_RECIPIENT=age1pq1new
expect_rc 1 "refused"
check "says so" says "does not decrypt to the edit"
check "uploads nothing" not_called "secrets.env.age.new"
check "the VPS file is unchanged" bash -c "grep -qxF \"BACKUP_AGE_RECIPIENT='age1pq1old'\" '$d/vps/secrets.env.age'"
check "leaves no working file" no_work_left

echo "Case: edit-secrets, wrong passphrase"
d="$(stage)"
: >"$d/stdin"
DECRYPT_FAIL=1 run "$d" edit-secrets.sh --set BACKUP_AGE_RECIPIENT=age1pq1new
expect_rc 1 "fails"
check "uploads nothing" not_called "secrets.env.age.new"
check "leaves no working file" no_work_left

echo
echo "Result: $pass passed, $fail failed"
if ((fail > 0)); then
  printf '  - %s\n' "${failures[@]}"
  exit 1
fi
