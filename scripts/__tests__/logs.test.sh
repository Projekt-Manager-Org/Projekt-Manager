#!/usr/bin/env bash
#
# Scenario tests for scripts/ops/logs.sh (#1589): one command lists the
# warnings and errors of all containers and the host, one line each.
#
# `journalctl` is a PATH stub over $FIX/journal, one entry per line. It
# applies the matches, --output-fields and the 4096-byte limit as the real one
# does, and records its arguments in $FIX/calls. `jq` is real.
#   JOURNAL=denied    no permission, exit 1
#   JOURNAL=own-only  no permission, but a journal of the user's own: exit 0
#   JOURNAL=breaks    fails after the entries
#   JOURNAL=garbled   an entry that is not JSON
#
# Usage:
#   bash scripts/__tests__/logs.test.sh

set -u

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LOGS="$REPO_ROOT/scripts/ops/logs.sh"

if ! command -v jq > /dev/null 2>&1; then
  echo "ERROR: jq is required." >&2
  exit 2
fi

TMP_ROOT="$(mktemp -d)"
# shellcheck disable=SC2317  # invoked via `trap cleanup EXIT`
cleanup() { rm -rf "$TMP_ROOT"; }
trap cleanup EXIT
export TZ=UTC

mkdir -p "$TMP_ROOT/bin"
cat > "$TMP_ROOT/bin/journalctl" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$FIX/calls"
all=false fields='' lines='' system='' follow='' matches=()
while (($#)); do
  case "$1" in
    --all) all=true ;;
    --system) system=1 ;;
    --follow) follow=1 ;;
    --output-fields=*) fields="${1#*=}" ;;
    -n) lines="$2" && shift ;;
    --since=nonsense) echo 'Failed to parse timestamp: nonsense' >&2 && exit 1 ;;
    [_A-Z]*=* | +) matches+=("$1") ;;
  esac
  shift
done
if [[ "${JOURNAL:-}" == denied ]]; then
  echo 'No journal files were opened due to insufficient permissions.' >&2
  exit 1
fi
if [[ "${JOURNAL:-}" == own-only ]]; then
  echo 'Hint: You are currently not seeing messages from other users and the system.' >&2
  [[ -n "$system" ]] || echo '{"MESSAGE":"own line","PRIORITY":"6","__REALTIME_TIMESTAMP":"1798712600000000"}'
  exit 0
fi
[[ "$lines" != 0 ]] || exit 0
tail -n "${lines:-+1}" "$FIX/journal" | jq -c --unbuffered --argjson all "$all" --arg fields "$fields" '
  select(. as $e | reduce $ARGS.positional[] as $m ([[]]; if $m == "+" then . + [[]] else .[-1] += [$m / "="] end)
    | any(.[]; group_by(.[0]) | all(.[]; any(.[]; . as [$name, $value] | [$e[$name]] | flatten | index($value)))))
  | if $fields == "" then . else with_entries(select(.key | startswith("__") or IN($fields / "," | .[]))) end
  | if $all then . else map_values(if type == "string" and length > 4096 then null else . end) end' --args -- "${matches[@]}"
[[ -z "$follow" ]] || sleep 30
[[ "${JOURNAL:-}" != garbled ]] || echo '{"MESSAGE":'
[[ "${JOURNAL:-}" != breaks ]]
STUB
chmod +x "$TMP_ROOT/bin/journalctl"

pass=0
fail=0
failures=()

record() { # <ok: yes|no> <label> <detail>
  if [[ "$1" == yes ]]; then
    pass=$((pass + 1))
    echo "  PASS — $2"
  else
    fail=$((fail + 1))
    failures+=("$2")
    printf '  FAIL — %s\n%s\n' "$2" "$3" | sed '3,$s/^/    /' | cat -v
  fi
}

fresh() {
  FIX="$(mktemp -d "$TMP_ROOT/case.XXXXXX")"
  export FIX
  : > "$FIX/journal"
  second=0
}

entry() { # <journal priority> <message> <further fields as JSON>
  jq -nc --arg priority "$1" --arg message "$2" --argjson more "$3" --arg time "$((1798712622 + second))000000" \
    '{MESSAGE: $message, PRIORITY: $priority, __REALTIME_TIMESTAMP: $time} + $more' >> "$FIX/journal"
  second=$((second + 1))
}
# As Docker's journald driver writes them: stdout is priority 6, stderr is 3.
from() { # <container name> <out|err> <message> [<further fields as JSON>]
  local priority=6 more="${4:-}"
  [[ "$2" == out ]] || priority=3
  entry "$priority" "$3" "$(jq -nc --arg name "$1" "{CONTAINER_NAME: \$name, SYSLOG_IDENTIFIER: \$name,
    _COMM: \"dockerd\", _TRANSPORT: \"journal\"} + ${more:-{\}}")"
}
app() { from projekt-manager-app-1 out "$@"; }
db() { from projekt-manager-db-1 err "2026-12-31 10:23:57.287 UTC [74] $1"; }
caddy() { from projekt-manager-caddy-1 err "$1"; }
# As systemd stores the daemon's own log: priority 6, whatever the level.
dockerd() { # <level> <rest of the line>
  entry 6 "time=\"2026-12-31T10:23:42.739589721Z\" level=$1 $2" \
    '{"SYSLOG_IDENTIFIER": "dockerd", "_COMM": "dockerd", "_TRANSPORT": "stdout"}'
}
host() { entry "$1" "$3" "{\"SYSLOG_IDENTIFIER\": \"$2\", \"_COMM\": \"$2\", \"_TRANSPORT\": \"syslog\"}"; }

# logs <expected-exit> <label> <args...>: leaves $FIX/out and $FIX/err.
logs() {
  local expected="$1" label="$2" actual=0
  shift 2
  : > "$FIX/calls"
  PATH="$TMP_ROOT/bin:$PATH" bash "$LOGS" "$@" > "$FIX/out" 2> "$FIX/err" || actual=$?
  if [[ "$actual" == "$expected" ]]; then
    record yes "$label" ""
  else
    record no "$label" "expected exit $expected, got $actual: $(cat "$FIX/err")"
  fi
}

prints() { # <label> <the whole of stdout>
  if [[ "$(cat "$FIX/out")" == "$2" ]]; then
    record yes "$1" ""
  else
    record no "$1" "$(diff <(echo "$2") "$FIX/out")"
  fi
}

has() { # <out|err|calls> <label> <text>
  grep -qF -- "$3" "$FIX/$1" && record yes "$2" "" || record no "$2" "no '$3' in: $(cat "$FIX/$1")"
}

lacks() { # <out|err|calls> <label> <text>
  grep -qF -- "$3" "$FIX/$1" && record no "$2" "'$3' in: $(cat "$FIX/$1")" || record yes "$2" ""
}

ID='b7e6c1de-2f0a-4c57-9a51-0f6f5d1c2a11'
ABORT='{"level":"warn","ts":1798712622.6,"logger":"http.handlers.reverse_proxy","msg":"aborting with incomplete response","upstream":"app:3000","duration":9.5,"request":{"remote_ip":"192.0.2.10","proto":"HTTP/3.0","method":"GET","host":"example.test","uri":"%s"},"error":"reading: context canceled"}'
NO_TLS='{"level":"%s","ts":1798717042.1507306,"logger":"%s","msg":"HTTP/%s skipped because it requires TLS","network":"tcp","addr":"%s"}'

echo "Case: warnings and worse of every source, by the level in the line"
fresh
app '{"level":"info","time":"2026-12-31T10:23:42.000Z","msg":"routine-app"}'
app '{"level":"warn","time":"2026-12-31T10:23:42.000Z","msg":"app-warning"}'
from projekt-manager-app-run-160025f0a138 out '{"level":"fatal","msg":"start-failed"}'
from projekt-manager-backup-1 out '{"level":"error","msg":"backup-run-failed","error_message":"no space"}'
from restore-drill out '{"level":"error","msg":"other-container"}'
caddy '{"level":"info","ts":1798712622.6,"msg":"routine-caddy"}'
caddy '{"level":"panic","ts":1798712622.6,"msg":"caddy-panic"}'
db 'LOG:  checkpoint starting: time'
db 'WARNING:  no usable system locales were found'
db 'PANIC:  could not write to file'
db 'FATAL:  the database system is starting up'
host 6 systemd 'Started a unit.'
host 4 kernel 'low on memory'
host 3 systemd 'Failed to start a unit.'
host 2 kernel 'disk failure'
logs 0 "runs"
prints "one line each: time, level, source, message; oldest first" "\
2026-12-31 10:23:43 WARN  app    app-warning
2026-12-31 10:23:44 FATAL app    start-failed
2026-12-31 10:23:45 ERROR backup backup-run-failed: no space
2026-12-31 10:23:46 ERROR restore-drill other-container
2026-12-31 10:23:48 FATAL caddy  caddy-panic
2026-12-31 10:23:50 WARN  db     no usable system locales were found
2026-12-31 10:23:51 FATAL db     could not write to file
2026-12-31 10:23:52 FATAL db     the database system is starting up
2026-12-31 10:23:54 WARN  host   kernel: low on memory
2026-12-31 10:23:55 ERROR host   systemd: Failed to start a unit.
2026-12-31 10:23:56 FATAL host   kernel: disk failure"
has err "counts what it read, per source" '11 of 14 lines shown: app 2 of 3, backup 1 of 1, caddy 1 of 2, db 3 of 4, host 3 of 3, restore-drill 1 of 1'
logs 0 "--all" --all
has out "--all lists routine container lines" 'INFO  db     checkpoint starting'
has out "--all lists routine host lines" 'INFO  host   systemd: Started a unit.'

echo "Case: a container line without a level is listed if it may be an error"
fresh
from projekt-manager-app-1 err 'FATAL ERROR: Reached heap limit'
from projekt-manager-db-1 out 'creating subdirectories ... ok'
app '{"level":"error","err":{"message":"cut-off'
app '{"level":"info","req":{"url":"/cut-off-info'
app '{"cut-off-before-its-level'
logs 0 "runs"
prints "stderr and cut-off JSON, not plain stdout" "\
2026-12-31 10:23:42 ?     app    FATAL ERROR: Reached heap limit
2026-12-31 10:23:44 ERROR app    {\"level\":\"error\",\"err\":{\"message\":\"cut-off
2026-12-31 10:23:46 ?     app    {\"cut-off-before-its-level"

echo "Case: a Postgres error is one line, its further lines need --all"
fresh
db 'ERROR:  relation "x" does not exist at character 18'
db 'STATEMENT:  SELECT hash'
from projekt-manager-db-1 err $'\tFROM x'
logs 0 "runs"
prints "the error only" "2026-12-31 10:23:42 ERROR db     relation \"x\" does not exist at character 18"
logs 0 "--all" --all
has out "--all lists the statement" 'INFO  db     STATEMENT: SELECT hash'
has out "to its last line" 'INFO  db      FROM x'

echo "Case: the Docker daemon's own errors, by the level in the line"
fresh
dockerd info 'msg="Loading containers: done."'
dockerd error 'msg="failed to start container" error="address already in use"'
dockerd warning 'msg="quoted: \" level=info \""'
logs 0 "default"
prints "listed as host lines" "\
2026-12-31 10:23:43 ERROR host   dockerd: msg=\"failed to start container\" error=\"address already in use\"
2026-12-31 10:23:44 WARN  host   dockerd: msg=\"quoted: \\\" level=info \\\"\""
has err "counted as read" 'host 2 of 3'
logs 0 "--source host" --source host
has out "--source host lists them" 'ERROR host   dockerd: msg="failed to start container"'

echo "Case: Docker restarts a container that stopped by itself"
fresh
CRASHED=b0b1828aa1794eae91f79af2e28b33f41db4916dc6d81a0b97d51a28bba413c9
SILENT=2f8001b7f504c9fb4e7c06019bf1e4086ba82aa88af4e8a70db9b1ba7d11d91c
app '{"level":"info","msg":"routine"}' "{CONTAINER_ID_FULL: \"$CRASHED\"}"
for id in "$CRASHED" "$SILENT"; do dockerd info "msg=\"restarting container\" container=$id exitCode=137 restartCount=1"; done
dockerd info "msg=\"received task-delete event from containerd\" container=$CRASHED"
logs 0 "default"
prints "an error, with the container's name if it logged before" "\
2026-12-31 10:23:43 ERROR host   dockerd: msg=\"restarting container\" container=projekt-manager-app-1 exitCode=137 restartCount=1
2026-12-31 10:23:44 ERROR host   dockerd: msg=\"restarting container\" container=$SILENT exitCode=137 restartCount=1"
logs 0 "--source host" --source host
has out "--source host names it too" 'container=projekt-manager-app-1 exitCode=137'

echo "Case: what a line shows besides the message"
fresh
app "{\"level\":\"error\",\"reqId\":\"$ID\",\"req\":{\"method\":\"GET\",\"url\":\"/api/projects\"},\"res\":{\"statusCode\":500},\"err\":{\"message\":\"Failed query: select 1\\nfrom x: lock timeout\",\"stack\":\"Error\\n    at a (b.ts:1:1)\"},\"msg\":\"request errored\"}"
app '{"level":"error","err":{"message":"Failed query: select 1: lock timeout"},"msg":"Failed query: select 1"}'
app '{"level":"error","event":"takeout-sweep","error_hint":"EACCES\n  caused by: disk","msg":"takeout-sweep"}'
app '{"level":"error","req":"not an object","err":"not an object","msg":"odd-shape"}'
# shellcheck disable=SC2059  # the format is the fixture
caddy "$(printf "$ABORT" /api/projects)"
logs 0 "runs"
prints "cause, URL, status and request ID, on one line" "\
2026-12-31 10:23:42 ERROR app    request errored: Failed query: select 1 from x: lock timeout | GET /api/projects | status 500 | request $ID
2026-12-31 10:23:43 ERROR app    Failed query: select 1: lock timeout
2026-12-31 10:23:44 ERROR app    takeout-sweep: EACCES caused by: disk
2026-12-31 10:23:45 ERROR app    odd-shape
2026-12-31 10:23:46 WARN  caddy  aborting with incomplete response: reading: context canceled | GET /api/projects"

echo "Case: routine warnings are hidden, and counted"
fresh
# shellcheck disable=SC2059  # the format is the fixture
caddy "$(printf "$ABORT" /api/events)"
# shellcheck disable=SC2059  # the format is the fixture
for version in 2 3; do caddy "$(printf "$NO_TLS" warn http "$version" :80)"; done
host 3 sshd 'error: kex_exchange_identification: Connection closed by remote host'
dockerd warning 'msg="healthcheck failed" actualDuration="975.841µs" error="Unavailable: connection error: desc = \"transport: Error while dialing: only one connection allowed\"" timeout=15s'
dockerd error 'msg="healthcheck failed fatally" error="session healthcheck failed fatally: Unavailable: connection error: desc = \"transport: Error while dialing: only one connection allowed\""'
logs 0 "default"
prints "a closed live-update stream, no HTTP/2 on port 80, sshd, dockerd after an image build" ""
has err "counted" 'caddy 0 of 3 (3 hidden, see --help)'
has err "the host's too" 'host 0 of 3 (3 hidden, see --help)'
logs 0 "--source host" --source host
has out "--source host lists sshd" 'sshd: error: kex_exchange_identification'
has out "--source host lists dockerd" 'only one connection allowed'
logs 0 "--source caddy" --source caddy
prints "--source caddy still hides the stream" ""
logs 0 "--all" --all
has out "--all lists the stream" '/api/events'
has out "--all lists sshd" 'sshd: error'
fresh
caddy '{"level":"error","logger":"http.log.error","msg":"dial tcp: connection refused","request":{"method":"GET","uri":"/api/events"},"status":502}'
# shellcheck disable=SC2059  # the format is the fixture
caddy "$(printf "$ABORT" /api/events-other)"
# shellcheck disable=SC2059  # the format is the fixture
for fields in 'warn http 2 :443' 'error http 2 :80' 'warn tls 3 :80'; do caddy "$(printf "$NO_TLS" $fields)"; done
host 3 my-sshd-watch 'not-the-daemon'
dockerd warning 'msg="healthcheck failed" error="Unavailable: connection refused"'
dockerd error 'msg="healthcheck failed fatally" error="Unavailable: connection refused"'
logs 0 "default"
prints "only those: not another error, URL, port or program" "\
2026-12-31 10:23:42 ERROR caddy  dial tcp: connection refused | GET /api/events | status 502
2026-12-31 10:23:43 WARN  caddy  aborting with incomplete response: reading: context canceled | GET /api/events-other
2026-12-31 10:23:44 WARN  caddy  HTTP/2 skipped because it requires TLS
2026-12-31 10:23:45 ERROR caddy  HTTP/2 skipped because it requires TLS
2026-12-31 10:23:46 WARN  caddy  HTTP/3 skipped because it requires TLS
2026-12-31 10:23:47 ERROR host   my-sshd-watch: not-the-daemon
2026-12-31 10:23:48 WARN  host   dockerd: msg=\"healthcheck failed\" error=\"Unavailable: connection refused\"
2026-12-31 10:23:49 ERROR host   dockerd: msg=\"healthcheck failed fatally\" error=\"Unavailable: connection refused\""

echo "Case: a blank line is read, not listed"
fresh
from projekt-manager-app-1 err $' \t'
logs 0 "default"
prints "no line" ""
has err "counted as read" 'app 0 of 1,'

echo "Case: client text cannot send control characters or fake a line"
fresh
app '{"level":"error","msg":"bidi \u202e zero-width \u200b"}'
app '{"level":"error","req":{"method":"GET","url":"/\u001b[2J\u0007\u007f\u009b1m"},"err":{"message":"a\r\nb","stack":"Error: a\r\n2026-12-31 10:00:00 FATAL app fake\n    at \u001b[31mx"},"msg":"m"}'
# journalctl prints a message with a control character, or not in UTF-8, as bytes.
from projekt-manager-app-1 err '' '{MESSAGE: ("bytes \u001b[31m" | explode + [255, 10] + ("end" | explode))}'
logs 0 "runs" --stack
if LC_ALL=C grep -qP '\x1b|\x07|\x7f|\xc2[\x80-\x9f]|\r' "$FIX/out"; then
  record no "no control character is left" "$(cat "$FIX/out")"
else
  record yes "no control character is left" ""
fi
has out "nor a format character" 'app    bidi � zero-width �'
has out "in a URL" '| GET /�[2J���1m'
has out "in a message given as bytes" 'app    bytes �[31mÿ end'
has out "a line break in a stack stays indented" '    2026-12-31 10:00:00 FATAL app fake'
[[ "$(grep -c '^2026' "$FIX/out")" == 3 ]] && record yes "one line per entry" "" || record no "one line per entry" "$(cat "$FIX/out")"

echo "Case: long lines"
fresh
long="$(printf 'x%.0s' {1..5000})"
app "{\"level\":\"error\",\"err\":{\"message\":\"boom\",\"stack\":\"Error: boom\\n    at $long (end.ts:1:1)\"},\"msg\":\"long\"}"
# Docker splits a line over 16 KB; other lines come in between.
app '{"level":"error","err":{"message":"spl' '{CONTAINER_PARTIAL_MESSAGE: "true", CONTAINER_PARTIAL_ID: "p1"}'
app '{"level":"warn","msg":"in between"}'
app 'it cause"},"msg":"split"}' '{CONTAINER_PARTIAL_ID: "p1", CONTAINER_PARTIAL_LAST: "true"}'
logs 0 "default"
prints "no stack; a split line is one line" "\
2026-12-31 10:23:42 ERROR app    long: boom
2026-12-31 10:23:44 WARN  app    in between
2026-12-31 10:23:45 ERROR app    split cause"
logs 0 "--stack" --stack
has out "--stack prints a stack over 4096 bytes" 'x (end.ts:1:1)'

echo "Case: a field the journal holds twice"
fresh
host 4 cron 'x'
jq -c '.MESSAGE = ["first", "second"] | .PRIORITY = ["4", "4"]' "$FIX/journal" > "$FIX/twice" && mv "$FIX/twice" "$FIX/journal"
logs 0 "runs"
prints "both values" "2026-12-31 10:23:42 WARN  host   cron: first second"

echo "Case: selection"
fresh
app "{\"level\":\"info\",\"reqId\":\"$ID\",\"msg\":\"request completed\"}"
app '{"level":"error","msg":"another request"}'
from projekt-manager-backup-1 out '{"level":"error","msg":"backup-run-failed"}'
logs 0 "default"
has calls "the last 24 hours" '--since=-24h'
logs 0 "--request" --request "${ID^^}"
prints "--request lists its lines at any level, no other" "2026-12-31 10:23:42 INFO  app    request completed | request $ID"
lacks calls "--request looks back without limit" '--since'
logs 0 "--request, not found" --request 00000000-0000-4000-8000-000000000000
has err "says so" 'Nothing found'
logs 0 "--request --since" --request "$ID" --since -7d
has calls "--since limits it" '--since=-7d'
logs 0 "--source backup" --source backup
prints "--source lists that source only" "2026-12-31 10:23:44 ERROR backup backup-run-failed"
has err "and counts only it" 'shown: backup 1 of 1'
lacks err "no other source" 'app'
logs 0 "--since and --until" --since 2026-12-31T10:00 --until -5min
has calls "--since is passed on" '--since=2026-12-31T10:00'
has calls "--until is passed on" '--until=-5min'

echo "Case: --follow"
fresh
app '{"level":"error","msg":"live"}'
PATH="$TMP_ROOT/bin:$PATH" setsid bash "$LOGS" --follow > "$FIX/out" 2> "$FIX/err" &
follower=$!
for _ in {1..50}; do
  [[ -s "$FIX/out" ]] && break
  sleep 0.1
done
kill -- "-$follower" 2> /dev/null
wait "$follower" 2> /dev/null
has out "prints a line while the journal is still open" 'live'
has calls "with the lines before the last boot, all of them" '--follow --merge --no-tail'

echo "Case: nothing found"
fresh
app '{"level":"info","msg":"routine"}'
logs 0 "is no failure"
prints "prints no line" ""
has err "says so in words" 'Nothing found'
has err "tells a quiet source" 'app 0 of 1,'
has err "from one without lines" 'db 0 of 0 (no lines in this time)'

echo "Case: a journal that cannot be read is never 'nothing found'"
for how in denied own-only breaks; do
  fresh
  app '{"level":"info","msg":"routine"}'
  JOURNAL="$how" logs 1 "$how"
  has err "$how: says so" 'ERROR: cannot read the system journal'
  lacks err "$how: claims nothing" 'Nothing found'
done

fresh
app '{"level":"error","msg":"listed"}'
JOURNAL=garbled logs 1 "an entry jq cannot read"
has err "says that the list is incomplete" 'ERROR: jq failed on a journal entry'
lacks err "and does not count" 'lines shown'

echo "Case: the closing count comes last"
fresh
for _ in {1..200}; do app '{"level":"error","msg":"many"}'; done
PATH="$TMP_ROOT/bin:$PATH" bash "$LOGS" > "$FIX/out" 2>&1
[[ "$(tail -n 1 "$FIX/out")" == '200 of 200 lines shown'* && "$(grep -c 'ERROR app    many$' "$FIX/out")" == 200 ]] \
  && record yes "also when both outputs share a pipe" "" || record no "also when both outputs share a pipe" "$(grep -vn 'many$' "$FIX/out")"

echo "Case: a reader that stops early"
fresh
for _ in {1..40}; do app '{"level":"error","msg":"many"}'; done
for _ in {1..8}; do cat "$FIX/journal" "$FIX/journal" > "$FIX/twice" && mv "$FIX/twice" "$FIX/journal"; done 2> /dev/null
# CI may start this test with SIGPIPE ignored.
PATH="$TMP_ROOT/bin:$PATH" env --default-signal=PIPE bash "$LOGS" 2> "$FIX/err" | head -n 1 > "$FIX/out"
rc=${PIPESTATUS[0]}
[[ "$rc" == 0 && ! -s "$FIX/err" ]] && record yes "is no failure" "" || record no "is no failure" "exit $rc: $(cat "$FIX/err")"

echo "Case: usage"
fresh
app '{"level":"info","msg":"routine"}'
logs 0 "--help" --help
has out "prints the usage" 'usage: logs.sh'
for args in '--unknown' 'app' '--source' '--source web' '--since' '--since nonsense' "--request ${ID%?}" \
  '--follow --until -1h' "--request $ID --source host"; do
  # shellcheck disable=SC2086  # word splitting wanted: the case's arguments
  logs 2 "'$args'" $args
done

echo
echo "Result: $pass passed, $fail failed"
if ((fail > 0)); then
  printf '  - %s\n' "${failures[@]}"
  exit 1
fi
