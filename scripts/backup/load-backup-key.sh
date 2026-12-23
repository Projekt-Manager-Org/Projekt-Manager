#!/usr/bin/env bash
#
# Operator helper: load the age private identity into the backup
# container's tmpfs for Tier 2 drills (docs/ops/backup/drills.md § Loading the backup key).
#
# Invoked from the VPS as:
#   docker exec -it projekt-manager-backup-1 load-backup-key
#
# Safety invariants enforced here (AC-175):
#   1. The destination directory MUST be a tmpfs mount. If a prior
#      compose edit accidentally dropped the tmpfs directive, this
#      script refuses to write — a persisted identity on the VPS disk
#      defeats the entire threat model.
#   2. The pasted material is validated by round-tripping through
#      age-keygen -y before anything is written; a malformed paste
#      (e.g., the operator copied the public recipient file instead of
#      the private identity) is rejected.
#   3. The derived recipient is compared to BACKUP_AGE_RECIPIENT. Mismatch =
#      operator loaded the wrong key pair; reject before a drill tick
#      tries a useless key.
#   4. The identity string lives in shell memory only for the duration
#      of this script; the variable is `unset` before exit. A
#      kernel-level secure-wipe of the memory pages is not attempted —
#      bash + libc do not provide that primitive, and pretending
#      otherwise would be a false assurance. `read -s` suppresses echo;
#      shell history doesn't capture variable contents.
#
# Output: one success line, no other stdout. Validation failures go to
# stderr. NEVER echo the pasted material.
set -euo pipefail

BACKUP_DIR="/run/backup-key"
BACKUP_FILE="${BACKUP_DIR}/identity"

# --- Invariant 1: /run/backup-key MUST be a tmpfs mount ---------------
#
# findmnt -T resolves the given path to its backing mount and prints
# the fstype. We accept only tmpfs. If findmnt isn't on this image for
# some reason, fall back to /proc/mounts.
fstype=""
if command -v findmnt >/dev/null 2>&1; then
  fstype="$(findmnt -T "$BACKUP_DIR" -n -o FSTYPE 2>/dev/null || true)"
fi
if [[ -z "$fstype" ]]; then
  # /proc/mounts fallback: find the longest mount whose path is a
  # prefix of BACKUP_DIR. A bare `index(p, mp) == 1` string-prefix match
  # is wrong: for BACKUP_DIR="/run/backup-key" a mount at "/run/backup"
  # would match (as would "/run/backup-keyboard" if a sibling mount
  # existed). Require that the next character after the match is
  # either end-of-string (exact equality) or `/` (the path is strictly
  # inside that mount). Longest match wins — sort-by-length, first
  # hit.
  fstype="$(awk -v p="$BACKUP_DIR" '
    {
      mp = $2
      mlen = length(mp)
      if (substr(p, 1, mlen) == mp \
          && (length(p) == mlen || substr(p, mlen + 1, 1) == "/") \
          && (mlen > best_len || best_len == 0)) {
        best_len = mlen
        best = $3
      }
    }
    END { print best }
  ' /proc/mounts)"
fi

if [[ "$fstype" != "tmpfs" ]]; then
  echo "ERROR: $BACKUP_DIR is not a tmpfs mount (detected: ${fstype:-unknown})." >&2
  echo "       Refusing to write the identity to persistent storage." >&2
  echo "       Fix: check docker-compose.yml services.backup.tmpfs directive." >&2
  exit 1
fi

# --- Invariant 3 preflight: BACKUP_AGE_RECIPIENT must be set ----------------
if [[ -z "${BACKUP_AGE_RECIPIENT:-}" ]]; then
  echo "ERROR: BACKUP_AGE_RECIPIENT not set in the backup container env." >&2
  echo "       Cannot verify the pasted identity matches the deployed recipient." >&2
  exit 1
fi

# --- Prompt ----------------------------------------------------------
echo "Paste the backup identity, finish with Ctrl-D:"
# -s  suppress echo (no visible leak to the terminal)
# -r  raw mode (preserve backslashes in the pasted material)
# -d $'\004' use EOT (Ctrl-D) as the delimiter so multi-line paste works
#
# shellcheck disable=SC2162  # -r is passed; -s implies no visible echo
# which makes the absence of -r's "no backslash escape" warning moot
IDENTITY=""
if ! IFS= read -r -s -d $'\004' IDENTITY; then
  # Non-zero from read on EOF is expected with -d; only care if the
  # buffer is empty.
  :
fi
# Clear the prompt line so `ps` / terminal scrollback don't linger on
# it. The value is already out-of-band in $IDENTITY.
printf '\n'

if [[ -z "$IDENTITY" ]]; then
  echo "ERROR: empty input — nothing written." >&2
  unset IDENTITY
  exit 1
fi

# --- Invariant 2 + 3: validate in memory, before any write ----------
# age-keygen -y reads the identity from stdin (no argv exposure) and
# prints the derived public recipient; malformed input exits non-zero.
# Nothing touches the tmpfs until the paste is valid, so a drill never
# sees an unvalidated file and a bad paste leaves an already-loaded key
# in place.
derived=""
if ! derived="$(printf '%s' "$IDENTITY" | age-keygen -y 2>/dev/null)"; then
  unset IDENTITY derived
  echo "ERROR: pasted material does not parse as a valid age identity." >&2
  echo "       Expected the file produced by 'age-keygen -o ...' —" >&2
  echo "       the one containing a line 'AGE-SECRET-KEY-PQ-1...'. Nothing persisted." >&2
  exit 1
fi

if [[ "$derived" != "$BACKUP_AGE_RECIPIENT" ]]; then
  unset IDENTITY derived
  echo "ERROR: the pasted identity's public recipient does not match BACKUP_AGE_RECIPIENT." >&2
  echo "       The identity is for a DIFFERENT key pair than the one backups" >&2
  echo "       are encrypted to. Drills would fail 100% with this key. Nothing persisted." >&2
  exit 1
fi

# --- Write to tmpfs, atomically --------------------------------------
# Write a temp file on the same tmpfs, then rename it over the loaded
# key, whose mode 0400 refuses a write in place: a drill sees either the
# previous file or the complete new one. The trap wipes the temp file on
# any exit short of success. umask 0077 so a race between creat() and
# chmod() cannot expose it to other UIDs.
TMP_FILE="${BACKUP_FILE}.tmp.$$"
trap 'rm -f "$TMP_FILE"; unset IDENTITY; exit 1' ERR HUP INT TERM
umask 0077
printf '%s' "$IDENTITY" > "$TMP_FILE"
chmod 0400 "$TMP_FILE"
mv -f "$TMP_FILE" "$BACKUP_FILE"
trap - ERR HUP INT TERM

# Clear the in-memory copy; the tmpfs file is the only remaining holder.
unset IDENTITY derived

echo "Backup key loaded. Next drill tick will use it."
