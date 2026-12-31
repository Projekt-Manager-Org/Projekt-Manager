# shellcheck shell=bash
#
# Sandbox for the scenario tests of the operator scripts (scripts/ops). Sourced
# by operator-scripts.test.sh and restore-backup.test.sh.
#
# `ssh`, `docker`, `npx` and `vim` are PATH stubs that log every call; `age`
# and `age-keygen` are stubs through the scripts' OP_AGE / OP_AGE_KEYGEN
# override (CI's lint job has no `age`). The stub "encryption" is a copy, so a
# plaintext can be asserted on; a stub recipient is the lowercased key line, so
# keyring comparisons are real comparisons.

# shellcheck disable=SC2034  # the constants are for the sourcing tests
{
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OPS="$REPO_ROOT/scripts/ops"
STAMP=2026-04-17T02:00:12.345Z
IMAGE=ghcr.io/projekt-manager-org/projekt-manager-backup:sha-abc
IDENTITY=AGE-SECRET-KEY-PQ-1BACKUPSECRET
K1=AGE-SECRET-KEY-1KEYONE
K2=AGE-SECRET-KEY-1KEYTWO
R1=age-secret-key-1keyone
R2=age-secret-key-1keytwo
}

# tmpfs root for every sandbox: the scripts refuse a non-tmpfs
# XDG_RUNTIME_DIR.
TMP_ROOT="$(mktemp -d -p /dev/shm)"
trap 'rm -rf "$TMP_ROOT"' EXIT

# A fresh sandbox per case. $d/vps/ is the VPS: secrets.env.age, the
# app container env (env/<NAME>), the backup container's /tmp. Knobs,
# read by the stubs at run time: FETCH_FAIL, VERIFY_FAIL=<exit code>, DECRYPT_FAIL,
# RECOVER_FAIL, RECOVER_DOWN=<key, or all without one> (no index), SQL_FAIL=<text in
# the statements>, RESTORE_FAIL, LIST_FAIL (backup storage is down), STOP_FAIL,
# OLD_DB=0 (the server has no app database), IMAGE_GONE=here|registry (from
# this computer; from the registry too), DOCKER_DOWN (on this computer), SSH_DOWN (ssh itself fails, exit 255), BAD_REMOTE (an
# odd mktemp result), SSH_DOWN_FOR=<NAME> (ssh fails reading only that
# variable), COPY_FAIL (the fetched pair cannot be copied), ENCRYPT_EMPTY (age -p as if the passphrase prompt
# got Enter: another passphrase), VIM_SED (the edit vim makes).
stage() {
  local d
  d="$(mktemp -d -p "$TMP_ROOT")"
  mkdir -p "$d/bin" "$d/run" "$d/vps/env" "$d/vps/tmp" "$d/out"
  : >"$d/calls"
  printf "POSTGRES_PASSWORD='pg-secret'\nBINARY_AGE_RECIPIENT='age1bin'\nBACKUP_AGE_RECIPIENT='age1pq1old'\nBACKUP_STORAGE_SECRET_KEY='bs-secret'\n" \
    >"$d/vps/secrets.env.age"
  echo "$R1" >"$d/vps/env/BINARY_AGE_RECIPIENT"
  printf 'projekt-manager-%s-1\n' db app caddy backup >"$d/vps/containers"

  cat >"$d/bin/ssh" <<'EOF'
#!/usr/bin/env bash
[[ "$1" == hetzner ]] || { echo "ssh stub: unexpected target $1" >&2; exit 99; }
shift
echo "ssh $*" >>"$STUB_DIR/calls"
[[ "${SSH_DOWN:-0}" == 1 || ( -n "${SSH_DOWN_FOR:-}" && "$*" == *"\"$SSH_DOWN_FOR\""* ) ]] &&
  { echo "ssh: connect to host hetzner: Connection refused" >&2; exit 255; }
# Like ssh, read stdin unless the caller closed it: a script that forgets
# to loses what the operator typed for its next prompt.
[[ "$*" == *"cat > "* || "$*" == *"docker exec -i "* ]] || cat >/dev/null
B="docker exec projekt-manager-backup-1"
R="$B node /app/dist/server/backup-runner.js"
case "$*" in
  "docker inspect --format '{{.Config.Image}}' projekt-manager-backup-1") echo "$STUB_IMAGE" ;;
  "$B mktemp -d /tmp/backup-work-XXXXXX") if [[ "${BAD_REMOTE:-0}" == 1 ]]; then echo '/tmp/backup-work-op1; rm -rf ~'; else echo /tmp/backup-work-op1; fi ;;
  "$R fetch /tmp/backup-work-op1"*)
    [[ "${FETCH_FAIL:-0}" == 1 ]] && { echo "backup-runner: fetch failed: no backup artifacts" >&2; exit 1; }
    echo "$STUB_STAMP"
    ;;
  "$R list")
    [[ "${LIST_FAIL:-0}" == 1 ]] && { echo "backup-runner: list failed: socket timed out" >&2; exit 1; }
    if [[ -f "$STUB_DIR/vps/backups" ]]; then cat "$STUB_DIR/vps/backups"; else echo "$STUB_STAMP"; fi ;;
  "$B cat /tmp/backup-work-op1/"*)
    [[ "${COPY_FAIL:-0}" == 1 ]] && exit 1
    last="${!#}"
    if [[ "$last" == *.manifest.json.age && -f "$STUB_DIR/vps/manifest.json" ]]; then
      cat "$STUB_DIR/vps/manifest.json"
    else
      echo "plain ${last##*/}"
    fi
    ;;
  "$B rm -rf /tmp/backup-work-op1") : ;;
  "docker inspect --format '{{range .Config.Env}}"*"projekt-manager-app-1")
    name="${*#*0) \"}" && name="${name%%\"*}"
    [[ -f "$STUB_DIR/vps/env/$name" ]] || { echo; exit 0; }
    echo "$name=$(cat "$STUB_DIR/vps/env/$name")"
    ;;
  "docker exec projekt-manager-db-1 psql -U pm -d projekt_manager -tAc \"SELECT original_key "*)
    # The newest upload, once the operator has made one.
    [[ -f "$STUB_DIR/vps/newest" ]] && cat "$STUB_DIR/vps/newest"
    exit 0
    ;;
  "docker start projekt-manager-backup-1") echo projekt-manager-backup-1 ;;
  "docker ps --format '{{.Names}}'") cat "$STUB_DIR/vps/containers" ;;
  "docker stop "*)
    [[ "${STOP_FAIL:-0}" == 1 ]] && exit 255
    for name in "${@:3}"; do
      grep -qxF -- "$name" "$STUB_DIR/vps/containers" || { echo "No such container: $name" >&2; exit 1; }
    done
    ;;
  "docker save $STUB_IMAGE | gzip -1") echo "the server's image" ;;
  "docker exec -i projekt-manager-db-1 psql -U pm -d "*)
    db="${*#* -d }" && db="${db%% *}"
    sql="$(cat)"
    sed "s/^/sql $db: /" <<<"$sql" >>"$STUB_DIR/calls"
    [[ -n "${SQL_FAIL:-}" && "$sql" == *"$SQL_FAIL"* ]] && { echo "ERROR:  stub" >&2; exit 3; }
    case "$sql" in
      "SELECT count(*) FROM pg_database WHERE datname = 'projekt_manager'") echo "${OLD_DB:-1}" ;;
      *query_to_xml*) cat "$STUB_DIR/vps/counts.json" ;;
      *json_build_object*) cat "$STUB_DIR/vps/known.json" ;;
      *string_agg*) echo "RE-2026-0250, ST-2026-0022" ;;
    esac
    ;;
  "docker exec -i projekt-manager-db-1 pg_restore "*)
    cat >"$STUB_DIR/restored-dump"
    [[ "${RESTORE_FAIL:-0}" == 1 ]] && { echo "pg_restore: error: stub" >&2; exit 1; }
    exit 0
    ;;
  "cat /opt/projekt-manager/secrets.env.age") cat "$STUB_DIR/vps/secrets.env.age" ;;
  "umask 077 && cat > /opt/projekt-manager/secrets.env.age.new") cat >"$STUB_DIR/vps/secrets.env.age.new" ;;
  "cd /opt/projekt-manager && cp -p secrets.env.age secrets.env.age.prev && mv secrets.env.age.new secrets.env.age")
    cp "$STUB_DIR/vps/secrets.env.age" "$STUB_DIR/vps/secrets.env.age.prev"
    mv "$STUB_DIR/vps/secrets.env.age.new" "$STUB_DIR/vps/secrets.env.age"
    ;;
  *) echo "ssh stub: unexpected $*" >&2; exit 99 ;;
esac
EOF
  cat >"$d/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >>"$STUB_DIR/calls"
case "$1" in
  version) [[ "${DOCKER_DOWN:-0}" == 0 ]] ;;
  image) [[ -z "${IMAGE_GONE:-}" ]] ;;
  pull) [[ "${IMAGE_GONE:-}" != registry ]] || { echo "manifest unknown" >&2; exit 1; } ;;
  load) cat >"$STUB_DIR/loaded-image" ;;
  run)
    # The files the verify mounts, as the container would read them.
    for a in "$@"; do
      [[ "$a" == *:/w/dump:ro ]] && cp "${a%%:*}" "$STUB_DIR/verified-dump"
    done
    [[ "${VERIFY_FAIL:-0}" == 0 ]] || { echo "backup-runner: verify failed: mismatch on projects" >&2; exit "$VERIFY_FAIL"; }
    echo "backup-runner: verify ok"
    ;;
  *) echo "docker stub: unexpected $*" >&2; exit 99 ;;
esac
EOF
  # Stub age: decrypt = copy, after checking the identity holds a key.
  cat >"$d/bin/age" <<'EOF'
#!/usr/bin/env bash
echo "age $*" >>"$STUB_DIR/calls"
case "$1" in
  --version) echo v1.4.0 ;;
  -d)
    [[ "${DECRYPT_FAIL:-0}" == 1 ]] && { echo "age: error: no identity matched any of the recipients" >&2; exit 1; }
    if [[ $# -eq 2 ]]; then cat "$2"; exit; fi
    if [[ "$2" == -i ]]; then grep -q AGE-SECRET-KEY "$3" || exit 1; shift 2; fi
    cp "$4" "$3"
    ;;
  -p)
    cp "$4" "$3"
    # Another passphrase: the check-decrypt no longer yields the edit.
    if [[ "${ENCRYPT_EMPTY:-0}" == 1 ]]; then echo "garbled" >"$3"; fi
    ;;
  *) echo "age stub: unexpected $*" >&2; exit 99 ;;
esac
EOF
  # Stub age-keygen: a key's recipient is its lowercased key line.
  cat >"$d/bin/age-keygen" <<'EOF'
#!/usr/bin/env bash
echo "age-keygen $*" >>"$STUB_DIR/calls"
case "$1" in
  -y) grep '^AGE-SECRET-KEY' "$2" | tr 'A-Z' 'a-z' ;;
  -pq) echo AGE-SECRET-KEY-PQ-1NEWKEY >"$3" ;;
  *) echo "age-keygen stub: unexpected $*" >&2; exit 99 ;;
esac
EOF
  cat >"$d/bin/npx" <<'EOF'
#!/usr/bin/env bash
echo "npx $*" >>"$STUB_DIR/calls"
[[ -n "${STORAGE_SECRET_KEY:-}" ]] && echo "npx env STORAGE_SECRET_KEY set" >>"$STUB_DIR/calls"
echo "npx env STORAGE_BUCKET=${STORAGE_BUCKET:-}" >>"$STUB_DIR/calls"
key="" since=""
while [[ $# -gt 0 ]]; do
  case "$1" in --key) key="$2" ;; --out) out="$2" ;; --since) since="$2" ;; esac
  shift
done
[[ "${RECOVER_DOWN:-}" == "${key:-all}" ]] && { echo "recover-objects: aborted — access denied" >&2; exit 3; }
mkdir -p "$out"
if [[ -z "${key:-}" ]]; then
  echo "npx since $since" >>"$STUB_DIR/calls"
  cp "$STUB_DIR/vps/index.json" "$out/index.json"
  while IFS= read -r file; do
    mkdir -p "$out/$(dirname "$file")"
    echo "content of $file" >"$out/$file"
  done < <(jq -r '.[] | .file // empty' "$out/index.json")
  ! jq -e 'any(.outcome == "failed")' "$out/index.json" >/dev/null
  exit
fi
if [[ "${RECOVER_FAIL:-0}" == 1 ]]; then
  printf '[{"key":"%s","outcome":"failed","error":"no identity matched"}]\n' "$key" >"$out/index.json"
  exit 1
fi
printf '%%PDF-1.4\n' >"$out/0001"
printf '[{"key":"%s","outcome":"recovered","file":"0001"}]\n' "$key" >"$out/index.json"
EOF
  cat >"$d/bin/vim" <<'EOF'
#!/usr/bin/env bash
echo "vim $*" >>"$STUB_DIR/calls"
sed -i "$VIM_SED" "${!#}"
EOF
  cat >"$d/bin/file" <<'EOF'
#!/usr/bin/env bash
echo "$1: PDF document"
EOF
  chmod +x "$d/bin/"*
  echo "$d"
}

run() {
  local d="$1" script="$2"
  shift 2
  out="$(PATH="$d/bin:$PATH" STUB_DIR="$d" STUB_IMAGE="$IMAGE" STUB_STAMP="$STAMP" \
    XDG_RUNTIME_DIR="$d/run" OP_AGE="$d/bin/age" OP_AGE_KEYGEN="$d/bin/age-keygen" \
    bash "$OPS/$script" "$@" 2>&1 <"$d/stdin")"
  rc=$?
}

pass=0
fail=0
failures=()

ok() {
  pass=$((pass + 1))
  echo "  PASS — $1"
}
ko() {
  fail=$((fail + 1))
  failures+=("$1")
  echo "  FAIL — $1"
  [[ -n "${out:-}" ]] && sed 's/^/      | /' <<<"$out"
  sed 's/^/      calls: /' "$d/calls"
}
check() {
  local label="$1"
  shift
  if "$@"; then ok "$label"; else ko "$label"; fi
}
expect_rc() {
  local want="$1" label="$2"
  if [[ "$rc" == "$want" ]]; then ok "$label (exit $rc)"; else ko "$label (expected exit $want, got $rc)"; fi
}
called() { grep -qF -- "$1" "$d/calls"; }
not_called() { ! called "$1"; }
says() { grep -qF -- "$1" <<<"$out"; }
not_says() { ! says "$1"; }
no_work_left() { [[ -z "$(ls -A "$d/run")" ]]; }
secrets() { cat "$d/vps/secrets.env.age"; }

