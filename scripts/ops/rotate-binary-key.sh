#!/usr/bin/env bash
#
# Binary key rotation, steps 1–2 (docs/ops/binary-key/rotation.md).
#
#   scripts/ops/rotate-binary-key.sh
#
# Checks the pasted keyring against the deployed recipients, mints the
# new key, has the operator save the new keyring and paste it back as
# saved, then writes both recipient variables through edit-secrets.sh.
# The deploy, its keyring paste and the verification stay manual.
#
# The new key is post-quantum (`-pq`), as BINARY_AGE_RECIPIENT requires.

set -euo pipefail

# shellcheck source=scripts/ops/lib/operator.sh
. "$(dirname "$0")/lib/operator.sh"

[ $# -eq 0 ] || { echo "usage: ${0##*/}" >&2; exit 2; }
op_require ssh "$KEYGEN"
op_workdir

op_paste_identity "$OP_WORK/current.txt" "the current binary keyring (password-manager entry)"
op_check_keyring "$OP_WORK/current.txt"

(umask 077 && "$KEYGEN" -pq -o "$OP_WORK/new.txt" 2>/dev/null)
(umask 077 && cat "$OP_WORK/new.txt" "$OP_WORK/current.txt" >"$OP_WORK/next.txt")

cat >&2 <<TEXT

The new keyring is in $OP_WORK/next.txt
Copy it into a NEW password-manager entry from another terminal, e.g.
  wl-copy < $OP_WORK/next.txt
Pause clipboard history first; clear the clipboard after. Keep the
current entry until rotation.md step 4.
TEXT
read -rp "Press Enter once the new entry is saved. " _

# Proves the saved entry holds every key: the deploy's paste and every
# later recovery read from it, not from this file.
op_paste_identity "$OP_WORK/saved.txt" "the new entry, as saved — the whole keyring, $(grep -c '^AGE-SECRET-KEY-' "$OP_WORK/next.txt") keys"
op_same_keys "$OP_WORK/saved.txt" "$OP_WORK/next.txt" ||
  op_die "the saved entry is not the new keyring — nothing was changed on the VPS"
echo "The saved entry holds the new keyring" >&2

# Printed first: if the upload below fails, rerun edit-secrets.sh with
# these two values — the saved entry already holds the new key.
mapfile -t values < <(op_rotation_values "$OP_WORK/new.txt" "$OP_WORK/current.txt")
printf '%s\n' "${values[@]}" >&2
"$(dirname "$0")/edit-secrets.sh" --set "${values[0]}" --set "${values[1]}"

cat >&2 <<TEXT

Next (rotation.md): redeploy and paste the NEW keyring at the prompt, then
verify per step 3.
TEXT
