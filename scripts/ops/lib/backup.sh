# shellcheck shell=bash
#
# Fetches one encrypted backup from the VPS, decrypts it here and checks it.
# Sourced after operator.sh by drill-backup.sh and restore-backup.sh.
#
# 1. The running backup container downloads the pair: `backup-runner fetch`.
#    The storage credentials stay on the VPS; only ciphertext crosses SSH.
# 2. The workstation's own `age` decrypts it with the pasted identity, in tmpfs.
# 3. The server's own image, run here with no network, restores the dump and
#    compares it with its manifest: `backup-runner verify`, the in-container
#    drill's own check.

BACKUP_CONTAINER="projekt-manager-backup-1"
BACKUP_RUNNER="/app/dist/server/backup-runner.js"

# A backup timestamp as backup-runner names its objects. Checked here as well:
# the value travels through the remote shell.
BACKUP_STAMP_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'

# Every backup timestamp, oldest first.
op_backup_list() {
  op_ssh docker exec "$BACKUP_CONTAINER" node "$BACKUP_RUNNER" list
}

op_backup_image() {
  op_ssh docker inspect --format "'{{.Config.Image}}'" "$BACKUP_CONTAINER" ||
    op_die "cannot inspect $BACKUP_CONTAINER on $SSH_TARGET"
}

# op_backup_get_image <image>: has the image on this computer. The registry
# keeps only the newest ones (ADR-0011); the server always has the one it runs.
op_backup_get_image() {
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9./:@_-]*$ ]] || op_die "unexpected image name '$1'"
  docker version >/dev/null 2>&1 || op_die "Docker does not run on this computer"
  if docker image inspect "$1" >/dev/null 2>&1; then return; fi
  echo "Getting the server's backup image…" >&2
  if docker pull --quiet "$1" >/dev/null; then return; fi
  echo "The registry does not have it. Copying it from the server…" >&2
  op_ssh "docker save $1 | gzip -1" | dd bs=1M status=progress | docker load --quiet >/dev/null ||
    op_die "the image $1 could not be copied from the server"
}

# op_backup_fetch [<timestamp>]: the named or the newest pair as
# $OP_WORK/dump.age and $OP_WORK/manifest.json.age. Sets BACKUP_STAMP, empty
# when nothing was fetched. Returns 1 when the pair is not here.
op_backup_fetch() {
  local remote args copied=0 pair name
  BACKUP_STAMP=""
  # Into the container's /tmp, copied over, removed. Should the connection
  # break first: the prefix is the one the container deletes when it starts
  # (src/server/services/backupWorkDir.ts).
  remote="$(op_ssh docker exec "$BACKUP_CONTAINER" mktemp -d /tmp/backup-work-XXXXXX)" || return 1
  [[ "$remote" =~ ^/tmp/backup-work-[A-Za-z0-9]+$ ]] || op_die "unexpected remote directory '$remote'"
  args=(fetch "$remote" ${1:+--ts "$1"})
  echo "The server downloads the backup…" >&2
  BACKUP_STAMP="$(op_ssh docker exec "$BACKUP_CONTAINER" node "$BACKUP_RUNNER" "${args[@]}")" || BACKUP_STAMP=""
  [[ "$BACKUP_STAMP" =~ $BACKUP_STAMP_RE ]] || BACKUP_STAMP=""
  if [ -n "$BACKUP_STAMP" ]; then
    copied=1
    echo "Backup: $BACKUP_STAMP. Copying it to this computer…" >&2
    for pair in dump:dump.age manifest.json:manifest.json.age; do
      name="$BACKUP_STAMP.${pair#*:}"
      op_ssh docker exec "$BACKUP_CONTAINER" cat "$remote/$name" |
        dd of="$OP_WORK/${pair%%:*}.age" bs=1M status=progress || copied=0
    done
  fi
  op_ssh docker exec "$BACKUP_CONTAINER" rm -rf "$remote"
  [ "$copied" -eq 1 ]
}

# op_backup_decrypt <identity file>: $OP_WORK/dump and $OP_WORK/manifest.json.
# Removes the identity and the ciphertext either way.
op_backup_decrypt() {
  local rc=0 f
  for f in dump manifest.json; do
    [ "$rc" -ne 0 ] || "$AGE" -d -i "$1" -o "$OP_WORK/$f" "$OP_WORK/$f.age" || rc=1
    rm -f "$OP_WORK/$f.age"
  done
  rm -f "$1"
  return "$rc"
}

# op_backup_verify <image>: restores the dump into a throwaway database and
# compares every table with the manifest. Returns 1 when they differ, another
# code when Docker could not run the check.
op_backup_verify() {
  echo "Checking the backup in a throwaway database, up to a few minutes…" >&2
  # The image runs as uid 70, so the plaintexts must be readable to it.
  # Mounted file by file: the 0700 tmpfs directory around them stays closed to
  # every other host user. No log driver: a failing restore's message can quote
  # row data.
  chmod 0644 "$OP_WORK/dump" "$OP_WORK/manifest.json"
  docker run --rm --network none --log-driver none \
    --read-only --tmpfs /tmp:rw,size=1g \
    -v "$OP_WORK/dump:/w/dump:ro" \
    -v "$OP_WORK/manifest.json:/w/manifest.json:ro" \
    "$1" verify /w/dump /w/manifest.json
}
