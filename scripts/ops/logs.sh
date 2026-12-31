#!/usr/bin/env bash
#
# Lists the warnings and errors of all containers and the host, one line each,
# from the systemd journal of the machine it runs on (#1589). Needs the group
# systemd-journal, no sudo. Usage: logs.sh --help
#
# EXIT CODES
#   0  done, also when nothing was found
#   1  the journal could not be read, or not completely
#   2  bad usage

set -euo pipefail

usage() {
  cat << 'USAGE'
usage: logs.sh [options]

Lists warnings and errors of the last 24 hours, oldest first.

  --since <time>     from then on: 2026-12-31T10:00, -7d, today
  --until <time>     up to then
  --source <name>    only app, db, backup, caddy or host
  --request <id>     every line of one request, however old
  --all              every level, nothing hidden, with the SQL of a Postgres error
  --stack            the stack trace of an error under its line
  --follow           keep listing new lines, without the closing count

Times are this machine's. Level "?": the line names none, but may be an error.
A container that crashed and was restarted is under host: Docker reports it.
Hidden, unless --all: closed live-update streams (Caddy, /api/events) and Caddy
without HTTP/2 and HTTP/3 on port 80. Also sshd and "only one connection
allowed" (Docker, after an image build), which --source host lists too.
USAGE
}

bad_usage() {
  echo "ERROR: $1" >&2
  usage >&2
  exit 2
}

since='' until='' source='' request='' all=false stack=false follow=false
while (($# > 0)); do
  case "$1" in
    --since | --until | --source | --request)
      [[ -n "${2:-}" ]] || bad_usage "$1 needs a value."
      printf -v "${1#--}" '%s' "$2"
      shift
      ;;
    --all | --stack | --follow) printf -v "${1#--}" true ;;
    --help) usage && exit 0 ;;
    *) bad_usage "unknown option: $1" ;;
  esac
  shift
done
[[ "$source" =~ ^(app|db|backup|caddy|host)?$ ]] || bad_usage "unknown source: $source"
request="${request,,}"
[[ "$request" =~ ^([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})?$ ]] || bad_usage "not a full request ID: $request"
[[ -z "$request" || "$source" != host ]] || bad_usage 'a host line carries no request ID.'
[[ -z "$until" || "$follow" == false ]] || bad_usage '--follow has no end, so no --until.'

# Without the group, journalctl exits 0 for a user with a journal of their own.
if [[ -z "$(journalctl --system -q -n 1 -o json)" ]]; then
  echo "ERROR: cannot read the system journal. Is $(id -un) in the group systemd-journal?" >&2
  exit 1
fi

[[ -n "$since$request" ]] || since='-24h'
range=(${since:+"--since=$since"} ${until:+"--until=$until"})
journalctl -q -n 0 "${range[@]}" || bad_usage 'journalctl does not accept this time.'

# The level of a container, and of the Docker daemon itself, is only in the line;
# that of the host is the journal's priority. By sender, not by container name:
# --follow then also sees a container that a deploy creates. containerd is left
# out: it logs lock waits as errors, and dockerd reports a failed start itself.
[[ -z "$request" ]] || all=true
matches=(_COMM=dockerd)
if [[ -n "$request" || ! "$source" =~ ^(host)?$ ]]; then
  matches+=(_TRANSPORT=journal) # without the daemon's own lines
elif [[ "$all" == true ]]; then
  matches=()
else
  matches+=(+ PRIORITY={0..4})
fi

# --all here: without it, journalctl writes a field over 4096 bytes as null.
fields='MESSAGE,PRIORITY,SYSLOG_IDENTIFIER,CONTAINER_NAME,CONTAINER_ID_FULL,CONTAINER_PARTIAL_ID,CONTAINER_PARTIAL_MESSAGE'
read=(journalctl -q -o json --all "--output-fields=$fields" "${range[@]}" "${matches[@]}")
# --merge: without it, --follow lists nothing from before the last boot.
[[ "$follow" == false ]] || read+=(--follow --merge --no-tail)

# shellcheck disable=SC2016  # jq program, not a shell expansion
program='
  # A repeated field is an array of its values. A value with control characters
  # or invalid UTF-8 is an array of bytes: read as Latin-1, which garbles its
  # umlauts but keeps the line.
  def text:
    if type != "array" then . // "" | tostring
    elif all(.[]; type == "number") then implode
    else map(text) | join(" ") end;
  # Client text must not move the cursor, reorder the text or start a line of its own.
  def flat: gsub("\\s+"; " ") | gsub("[\\p{Cc}\\p{Cf}]"; "\ufffd");
  def pick(f): first(f | strings | select(. != "")) // null;

  def postgres: "^\\S+ \\S+ \\S+ \\[\\d+\\] ";
  def docker: "^time=\"[^\"]*\" level=(?<l>\\w+) ";
  def levels: {trace: "trace", debug: "debug", info: "info", warn: "warn", warning: "warn", error: "error", fatal: "fatal",
    dpanic: "fatal", panic: "fatal", LOG: "info", WARNING: "warn", ERROR: "error", FATAL: "fatal", PANIC: "fatal"};
  # Docker logs a crash as info: it restarts only what stopped by itself.
  # Without a level of its own, stderr and cut-off JSON may be an error. Stdout
  # text is not, nor are the further lines of a Postgres message.
  def level($from; $line; $json):
    if $from == "host" then
      ($line | select(test(docker + "msg=\"restarting container\" ")) | "error")
      // levels[$line | capture(docker).l]
      // ["fatal", "fatal", "fatal", "error", "warn"][.PRIORITY | text[0:1] | tonumber? // 6] // "info"
    else
      levels[$json.level // ($line | capture("^\\{\"level\":\"(?<l>\\w+)\"", postgres + "(?<l>[A-Z]+):").l) // "" | tostring]
      // if $from == "db" and ($line | test("^\t|" + postgres + "(DETAIL|HINT|CONTEXT|QUERY|STATEMENT|LOCATION):")) then "info"
         elif ($line | startswith("{")) or (.PRIORITY | text | startswith("3")) then "?"
         else "info" end
    end;

  def hidden($from; $line; $json):
    ($from == "host" and $source == "" and (.SYSLOG_IDENTIFIER | text
      | startswith("sshd") or (. == "dockerd" and ($line | contains("only one connection allowed")))))
    or ($from == "caddy" and $json.level == "warn" and (
      ($json.msg == "aborting with incomplete response" and ($json | pick(.request.uri?) // "" | test("^/api/events(\\?|$)")))
      or ($json.logger == "http" and $json.addr == ":80"
        and ($json.msg | IN("HTTP/2", "HTTP/3" | . + " skipped because it requires TLS")))));

  # Message and cause, neither twice, then what there is of URL, status and request ID.
  def details:
    (pick(.msg) // tojson) as $msg
    | (pick(.error_message, .error_hint, .error, .err.message?) // "") as $cause
    | [ if $msg | contains($cause) then $msg elif $cause | startswith($msg) then $cause else "\($msg): \($cause)" end,
        (pick(.req.method?, .request.method?) as $method | pick(.req.url?, .request.uri?) | values | "\($method) \(.)"),
        "status \(first(.res.statusCode?, .status, .statusCode | numbers))",
        "request \(pick(.reqId) | values)" ]
    | join(" | ");

  def closing:
    . as $s
    | (.shown | add // 0) as $shown
    | if $source != "" then [$source]
      else ["app", "backup", "caddy", "db", ("host" | select($request == ""))] + (.read | keys) | unique end
    | map("\(.) \($s.shown[.] // 0) of \($s.read[.] // 0)"
        + if $s.hidden[.] then " (\($s.hidden[.]) hidden, see --help)"
          elif $s.read[.] or . == "host" then ""
          else " (no lines in this time)" end)
    | if $shown == 0 then "Nothing found. " else "" end
      + "\($shown) of \($s.read | add // 0) lines shown: " + join(", ");

  def lines($from; $line; $json; $level; $names):
    (.__REALTIME_TIMESTAMP | tonumber / 1000000 | floor | strflocaltime("%Y-%m-%d %H:%M:%S"))
      + " " + ($level | ascii_upcase + "     ")[0:6] + $from + "      "[($from | length):] + " "
      + (if $from == "host" then "\(.SYSLOG_IDENTIFIER | text): \($line | sub(docker; "") | sub("container=(?<id>[0-9a-f]{64})"; "container=" + ($names[.id] // .id)))"
        elif $json then $json | details
        else $line | sub(postgres + "((LOG|WARNING|ERROR|FATAL|PANIC):\\s+)?"; "") end | flat),
    if $stack then $json | pick(.err.stack?, .err_trace?) // empty | split("\n")[] | "    " + flat else empty end;

  foreach inputs as $e ({read: {}, shown: {}, names: {}};
    .out = []
    | if $e == "end" then .out = [closing + "\n" | stderr | empty]
      else ($e.CONTAINER_NAME | text | if . == "" then "host" else capture("^projekt-manager-(?<s>\\w+)-").s // . end) as $from
      | ($e.CONTAINER_PARTIAL_ID | text) as $id
      | if $from == "host" then . else .names[$e.CONTAINER_ID_FULL | text] = ($e.CONTAINER_NAME | text) end
      | if $source != "" and $from != $source then .
        # Docker splits a line over 16 KB; its last part lacks this mark.
        elif $e.CONTAINER_PARTIAL_MESSAGE then .parts[$id] += ($e.MESSAGE | text)
        else ((.parts[$id] // "") + ($e.MESSAGE | text)) as $line
        | del(.parts[$id])
        | .read[$from] += 1
        | if $line | contains($request) and test("\\S") | not then .
          else (if $from == "host" then null else $line | try fromjson catch null | objects end // null) as $json
          | ($e | level($from; $line; $json)) as $level
          | if $all or ($level | IN("warn", "error", "fatal", "?")) | not then .
            elif ($all | not) and ($e | hidden($from; $line; $json)) then .hidden[$from] += 1
            else .shown[$from] += 1 | .names as $names | .out = [$e | lines($from; $line; $json; $level; $names)] end
          end
        end
      end;
    .out[])'

# The marker makes jq print the closing count: only after a complete read.
# Unbuffered: for --follow, and so that the count on stderr comes last.
set +e
{ "${read[@]}" && echo '"end"'; } \
  | jq -nr --unbuffered --arg source "$source" --arg request "$request" \
    --argjson all "$all" --argjson stack "$stack" "$program"
status=("${PIPESTATUS[@]}")
case "${status[1]}" in
  0) ;;
  141) exit 0 ;; # the reader has seen enough: logs.sh | head
  *) echo 'ERROR: jq failed on a journal entry; the list above is incomplete.' >&2 && exit 1 ;;
esac
if ((status[0] != 0)); then
  echo 'ERROR: cannot read the system journal; the list above is incomplete.' >&2
  exit 1
fi
