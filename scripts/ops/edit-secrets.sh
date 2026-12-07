#!/usr/bin/env bash
#
# Change values in the VPS's secrets.env.age (docs/ops/manual-deploy.md
# § Rotate a secret).
#
#   scripts/ops/edit-secrets.sh                       # edit in vim
#   scripts/ops/edit-secrets.sh --set KEY=VALUE ...   # set public values
#
# Fetches the file over SSH, decrypts it into tmpfs with the passphrase,
# applies the change, re-encrypts it, checks the result decrypts with the
# passphrase, and installs it. The file it replaces stays on the VPS as
# secrets.env.age.prev — the rollback. Takes effect at the next deploy.
#
# --set lands in shell history: use it for public values (recipients,
# endpoints); change a secret in the editor.

set -euo pipefail

# shellcheck source=scripts/ops/lib/operator.sh
. "$(dirname "$0")/lib/operator.sh"

REMOTE_DIR="/opt/projekt-manager"
KEY_RE='^[A-Z_][A-Z0-9_]*$'

usage() {
  echo "usage: ${0##*/} [--set KEY=VALUE ...]" >&2
  exit 2
}

sets=()
while [ $# -gt 0 ]; do
  case "$1" in
    --set)
      [ $# -ge 2 ] || usage
      [[ "${2%%=*}" =~ $KEY_RE && "$2" == *=* ]] || op_die "--set wants KEY=VALUE, got '${2%%=*}'"
      [[ "${2#*=}" != *"'"* && "${2#*=}" != *$'\n'* ]] || op_die "${2%%=*}: a value cannot hold ' or a newline"
      sets+=("$2")
      shift
      ;;
    *) usage ;;
  esac
  shift
done

op_require ssh "$AGE"
[ ${#sets[@]} -gt 0 ] || op_require vim
op_workdir

op_ssh cat "$REMOTE_DIR/secrets.env.age" >"$OP_WORK/old.age"
echo "Decrypting secrets.env.age from $SSH_TARGET" >&2
"$AGE" -d -o "$OP_WORK/secrets.env" "$OP_WORK/old.age"
cp "$OP_WORK/secrets.env" "$OP_WORK/before.env"

if [ ${#sets[@]} -gt 0 ]; then
  for kv in "${sets[@]}"; do
    k="${kv%%=*}"
    line="$k='${kv#*=}'"
    if grep -q "^$k=" "$OP_WORK/secrets.env"; then
      K="$k" L="$line" awk 'index($0, ENVIRON["K"] "=") == 1 { print ENVIRON["L"]; next } { print }' \
        "$OP_WORK/secrets.env" >"$OP_WORK/next.env"
      mv "$OP_WORK/next.env" "$OP_WORK/secrets.env"
    else
      printf '%s\n' "$line" >>"$OP_WORK/secrets.env"
    fi
  done
else
  # No swap, viminfo or personal vimrc: nothing outlives the teardown.
  vim --clean -n "$OP_WORK/secrets.env"
fi

if cmp -s "$OP_WORK/before.env" "$OP_WORK/secrets.env"; then
  echo "No change; nothing uploaded." >&2
  exit 0
fi

# deploy.sh evals the file: every new or changed line must be a comment,
# blank, or KEY='value' without a quote inside.
bad="$(comm -13 <(sort "$OP_WORK/before.env") <(sort "$OP_WORK/secrets.env") |
  grep -cvE "^(#.*|[A-Z_][A-Z0-9_]*='[^']*')?\$" || true)"
[ "$bad" -eq 0 ] || op_die "$bad changed line(s) are not KEY='value' (no ' inside) — nothing uploaded"

# Key names only: the values are secrets.
changed="$({ diff <(sort "$OP_WORK/before.env") <(sort "$OP_WORK/secrets.env") || true; } |
  sed -n 's/^[<>] \([A-Z_][A-Z0-9_]*\)=.*/\1/p' | sort -u | paste -sd ' ' -)"
echo "Changed: ${changed:-comments only}" >&2

echo "Encrypting — enter the secrets.env.age passphrase twice" >&2
"$AGE" -p -o "$OP_WORK/new.age" "$OP_WORK/secrets.env"
# An empty passphrase prompt makes age generate one: the file would no
# longer open with the custody passphrase. Proven before anything moves.
echo "Checking the new file — enter the passphrase once more" >&2
"$AGE" -d "$OP_WORK/new.age" | cmp -s - "$OP_WORK/secrets.env" ||
  op_die "the new file does not decrypt to the edit with that passphrase — nothing uploaded"
op_ssh_upload "umask 077 && cat > $REMOTE_DIR/secrets.env.age.new" <"$OP_WORK/new.age"
op_ssh "cd $REMOTE_DIR && cp -p secrets.env.age secrets.env.age.prev && mv secrets.env.age.new secrets.env.age"
echo "Installed on $SSH_TARGET; the file it replaced is secrets.env.age.prev. Redeploy to apply." >&2
