# shellcheck shell=bash
#
# Shared helpers for the operator scripts in scripts/ops (#1241). Sourced,
# never executed.
#
# What every operator script needs and should not reimplement:
#   - a tmpfs working directory, removed on any exit (docs/ops/index.md
#     § Working file);
#   - pasting a secret with echo off;
#   - reading deployed state from the VPS over SSH, as the deploy user
#     (SSH_TARGET, default `hetzner`, like the sync scripts).

SSH_TARGET="${SSH_TARGET:-hetzner}"
# By absolute path, as the app calls them (CONTRIBUTING.md § Runtime
# Requirements). Overridable for the script self-tests only: CI's lint
# job has no `age`.
# shellcheck disable=SC2034  # used by the sourcing scripts
AGE="${OP_AGE:-/usr/bin/age}"
KEYGEN="${OP_AGE_KEYGEN:-/usr/bin/age-keygen}"

op_die() {
  printf '%s: %s\n' "${0##*/}" "$*" >&2
  exit 1
}

op_require() {
  local cmd
  for cmd in "$@"; do
    command -v "$cmd" >/dev/null 2>&1 || op_die "'$cmd' is required"
  done
}

# Creates OP_WORK under $XDG_RUNTIME_DIR, mode 0700, and removes it on
# exit. Refuses unless it is tmpfs: a plaintext identity or secrets file
# must not reach a disk.
op_workdir() {
  [ -n "${XDG_RUNTIME_DIR:-}" ] || op_die "XDG_RUNTIME_DIR is not set (a tmpfs directory is required)"
  [ "$(stat -f -c %T "$XDG_RUNTIME_DIR")" = tmpfs ] ||
    op_die "$XDG_RUNTIME_DIR is not tmpfs"
  OP_WORK="$(mktemp -d "$XDG_RUNTIME_DIR/pm-ops.XXXXXX")"
  umask 077
  op_on_exit op_cleanup
}

# op_on_exit <function>: runs it with the exit code however the script ends.
# A signal can come while it already runs: Ctrl-C pressed twice, a window
# closed at a prompt. An `exit` would then cut it short, so it starts over.
op_on_exit() {
  # shellcheck disable=SC2064  # the name now, the code at the end
  trap "$1 \$?" EXIT
  # shellcheck disable=SC2064
  trap "trap '' INT TERM HUP; $1 130; trap - EXIT; exit 130" INT TERM HUP
}

op_cleanup() {
  [ -n "${OP_WORK:-}" ] && rm -rf "$OP_WORK"
  # Throws away what the script did not read. After a paste at the wrong prompt,
  # that is the rest of a key, and the operator's shell would run it.
  if [ -t 0 ]; then
    stty -echo -icanon min 0 time 2 2>/dev/null || true # input ends after 0.2 s of silence
    cat >/dev/null 2>&1 || true
    stty echo icanon min 1 time 0 2>/dev/null || true
  fi
  return 0
}

# op_paste <file> <what>: reads pasted text until Ctrl-D into <file>,
# mode 0600, echo off while a terminal is attached.
op_paste() {
  # Echo off first: a quick paste would show.
  [ -t 0 ] && stty -echo
  printf 'Paste %s, then Enter and Ctrl-D:\n' "$2" >&2
  (umask 077 && cat >"$1")
  [ -t 0 ] && stty echo
  [ -s "$1" ] || op_die "nothing pasted for $2"
}

# op_paste_identity <file> <what>: op_paste for an age identity or
# keyring. Refuses a paste with no identity line: the public age1...
# recipients sit next to it in secrets.env and are the likely slip.
op_paste_identity() {
  op_paste "$1" "$2 (its AGE-SECRET-KEY-... lines)"
  grep -q '^AGE-SECRET-KEY-' "$1" ||
    op_die "no AGE-SECRET-KEY- line pasted for $2 — age1... lines are the public recipients, not the identity"
}

# The remote login shell joins and re-parses the arguments: pass only
# values checked against a strict pattern, never free text. Stdin stays
# with the script: what the operator types early is meant for a prompt.
op_ssh() {
  # shellcheck disable=SC2029
  ssh "$SSH_TARGET" "$@" </dev/null
}

# op_ssh_upload <remote command>: as op_ssh, with the script's stdin.
op_ssh_upload() {
  # shellcheck disable=SC2029
  ssh "$SSH_TARGET" "$@"
}

APP_CONTAINER="projekt-manager-app-1"

# op_app_env <NAME>: a value the app container was started with; empty when
# unset. From its configuration, so also from a stopped container. A failed
# call is an error, not an empty value: a missed retired recipient would pass a
# keyring check.
op_app_env() {
  local line
  line="$(op_ssh "docker inspect --format '{{range .Config.Env}}{{if eq (index (split . \"=\") 0) \"$1\"}}{{.}}{{end}}{{end}}' $APP_CONTAINER")" ||
    op_die "cannot read $1 from $APP_CONTAINER on $SSH_TARGET"
  printf '%s\n' "${line#*=}"
}

# op_check_keyring <file>: the binary keyring's recipients are exactly the
# deployed BINARY_AGE_RECIPIENT plus BINARY_AGE_RETIRED_RECIPIENTS. Names
# each difference as load-binary-key does; recipients are public.
op_check_keyring() {
  local have want
  local active retired backup
  have="$("$KEYGEN" -y "$1" | sort)" || op_die "the pasted keyring does not parse"
  # Explicit returns: callers may run this where errexit is off.
  active="$(op_app_env BINARY_AGE_RECIPIENT)" || return 1
  retired="$(op_app_env BINARY_AGE_RETIRED_RECIPIENTS)" || return 1
  want="$(printf '%s\n%s\n' "$active" "$retired" | tr ',' '\n' | tr -d ' \t\r' | sed '/^$/d' | sort)"
  [ -n "$want" ] || op_die "cannot read the deployed recipients from $APP_CONTAINER on $SSH_TARGET"
  if [ "$have" != "$want" ]; then
    # diff exits 1 on a difference; that must not end the script here.
    { diff <(printf '%s\n' "$want") <(printf '%s\n' "$have") || true; } |
      sed -n 's/^< /missing:  /p; s/^> /unlisted: /p' | op_shorten >&2
    # The two identities sit side by side in the password manager.
    backup="$(op_app_env BACKUP_AGE_RECIPIENT 2>/dev/null)" || backup=""
    if [ -n "$backup" ] && printf '%s\n' "$have" | grep -qxF -- "$backup"; then
      echo "That paste holds the backup identity (BACKUP_AGE_RECIPIENT), not the binary keyring." >&2
    fi
    op_die "the keyring does not match the deployed recipients"
  fi
  echo "Keyring matches the deployed recipients ($(printf '%s\n' "$have" | wc -l) keys)" >&2
}

# Sets RECOVERY_KEY_ID and RECOVERY_KEY, the B2 key that can only read files.
op_ask_recovery_key() {
  read -rp "B2 read-only recovery key (object-storage-provisioning.md) — keyID: " RECOVERY_KEY_ID
  read -rsp "B2 read-only recovery key — applicationKey (hidden): " RECOVERY_KEY
  echo >&2
}

# op_recover_objects <arguments>: recover-objects.ts with that key, on the
# app's file storage. Its exit code: 1 = some versions failed, see the index;
# any other than 0 = no index.
op_recover_objects() {
  local endpoint bucket region prefix
  # Explicit returns: callers may run this where errexit is off.
  endpoint="$(op_app_env STORAGE_ENDPOINT)" || return 3
  bucket="$(op_app_env STORAGE_BUCKET)" || return 3
  region="$(op_app_env STORAGE_REGION)" || return 3
  prefix="$(op_app_env STORAGE_KEY_PREFIX)" || return 3
  (cd "$(dirname "${BASH_SOURCE[0]}")/../../.." &&
    STORAGE_ENDPOINT="$endpoint" STORAGE_BUCKET="$bucket" STORAGE_REGION="$region" \
      STORAGE_KEY_PREFIX="$prefix" \
      STORAGE_ACCESS_KEY="$RECOVERY_KEY_ID" STORAGE_SECRET_KEY="$RECOVERY_KEY" \
      npx --no-install tsx scripts/binary-key/recover-objects.ts "$@")
}

# op_shorten: cuts lines past 80 characters; a post-quantum recipient is
# 1959 and unreadable whole.
op_shorten() {
  awk '{ if (length($0) > 80) print substr($0, 1, 40) "..."; else print }'
}

# op_same_keys <a> <b>: both identity files hold the same keys.
op_same_keys() {
  [ "$("$KEYGEN" -y "$1" | sort)" = "$("$KEYGEN" -y "$2" | sort)" ]
}

# op_rotation_values <new> <current>: the two recipient variables after a
# rotation — the new key active, every current one retired.
op_rotation_values() {
  printf 'BINARY_AGE_RECIPIENT=%s\n' "$("$KEYGEN" -y "$1")"
  printf 'BINARY_AGE_RETIRED_RECIPIENTS=%s\n' "$("$KEYGEN" -y "$2" | paste -sd, -)"
}
