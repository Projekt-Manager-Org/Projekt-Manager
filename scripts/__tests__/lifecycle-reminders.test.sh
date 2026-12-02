#!/usr/bin/env bash
#
# Scenario tests for scripts/ci/lifecycle-reminders.sh (#1185).
#
# Weekly, the script opens an issue, assigned to the maintainer, when a
# quarter's lifecycle review has none yet, and one per expiring
# exception file and date within the lead time. `gh` is replaced by a
# stub on PATH that serves per-case fixtures and records every call, so
# no network and no token. TODAY pins the date.
#
# Fixture shape is the real endpoint's: GET /repos/{r}/issues.
#
# Exits 0 when every case matches its expectation; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/lifecycle-reminders.test.sh

set -u

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$REPO_ROOT/scripts/ci/lifecycle-reminders.sh"

if ! command -v jq > /dev/null 2>&1; then
  echo "ERROR: jq is required." >&2
  exit 2
fi

TMP_ROOT="$(mktemp -d)"
# shellcheck disable=SC2317  # invoked via `trap cleanup EXIT`
cleanup() { rm -rf "$TMP_ROOT"; }
trap cleanup EXIT

REPO='Projekt-Manager-Org/Projekt-Manager'

# ---------------------------------------------------------------------
# `gh` stub. Reads the case directory from $GH_CASE_DIR:
#   issues.json   served for GET .../issues?... (missing → error)
# A listing read without --paginate fails: real `gh` would return page 1
# only, and a truncated list re-opens every issue beyond it. Without
# state=all it serves the open issues only, as the API does.
#   post-fails    present → every -X POST fails
#   calls         every invocation, one argument per line, `--` between
# ---------------------------------------------------------------------
STUB_BIN="$TMP_ROOT/bin"
mkdir -p "$STUB_BIN"
cat > "$STUB_BIN/gh" <<'STUB'
#!/usr/bin/env bash
dir="$GH_CASE_DIR"
printf '%s\n' "$@" -- >> "$dir/calls"
case " $* " in
  *' -X POST '*)
    [[ -f "$dir/post-fails" ]] && { echo "gh: HTTP 422" >&2; exit 1; }
    echo '{"number":99}' ;;
  *' --paginate '*'/issues?'*)
    [[ -f "$dir/issues.json" ]] || { echo "gh: HTTP 502" >&2; exit 1; }
    # The API lists open issues only unless asked for state=all.
    if [[ "$*" == *state=all* ]]; then cat "$dir/issues.json"
    else jq 'map(select(.state == "open"))' "$dir/issues.json"; fi ;;
  *) echo "gh stub: unexpected call: $*" >&2; exit 1 ;;
esac
STUB
chmod +x "$STUB_BIN/gh"

PASS=0
FAIL=0

# A fixture tree with no exception files; a case writes the ones it needs.
new_case() {
  CASE="$(mktemp -d "$TMP_ROOT/case.XXXXXX")"
  ROOT="$CASE/repo"
  mkdir -p "$ROOT"
  : > "$CASE/calls"
  echo '[]' > "$CASE/issues.json"
  TODAY='2027-01-10'
}

# reported <title> [login] [state]: the issue listing holds this one issue.
reported() {
  jq -n --arg t "$1" --arg l "${2:-github-actions[bot]}" --arg s "${3:-closed}" \
    '[{number: 1, title: $t, state: $s, user: {login: $l}}]' > "$CASE/issues.json"
}

# run_case <desc> <want_rc> [root]: root defaults to the case's fixture tree.
run_case() {
  local desc="$1" want_rc="$2" root="${3:-$ROOT}" rc
  (
    PATH="$STUB_BIN:$PATH"
    export PATH GH_CASE_DIR="$CASE"
    export GITHUB_REPOSITORY="$REPO" MAINTAINER='vlzware'
    export LIFECYCLE_REPO_ROOT="$root" TODAY
    bash "$SCRIPT"
  ) > "$CASE/out" 2>&1
  rc=$?
  if [[ $rc -eq $want_rc ]]; then
    PASS=$((PASS + 1))
  else
    printf 'FAIL  %s\n      want exit %d, got %d\n' "$desc" "$want_rc" "$rc"
    sed 's/^/      /' "$CASE/out"
    FAIL=$((FAIL + 1))
  fi
}

# expect_error <desc> <regex>: an ::error:: line matches, not just any log line.
expect_error() {
  if grep -qE -- "^::error::.*$2" "$CASE/out"; then PASS=$((PASS + 1)); else
    printf 'FAIL  %s\n      no ::error:: line matches: %s\n' "$1" "$2"; FAIL=$((FAIL + 1)); fi
}

# writes: the -X POST calls, each joined onto one line.
writes() { awk 'BEGIN{RS="--\n"} /-X\nPOST/ {gsub("\n"," "); print}' "$CASE/calls"; }

# expect_writes <desc> <count>
expect_writes() {
  local got
  got="$(writes | grep -c . || true)"
  if [[ "$got" -eq "$2" ]]; then
    PASS=$((PASS + 1))
  else
    printf 'FAIL  %s\n      want %d write(s), got %d\n' "$1" "$2" "$got"
    writes | sed 's/^/      /'
    FAIL=$((FAIL + 1))
  fi
}

# expect_write <desc> <regex>: some write matches.
expect_write() {
  if writes | grep -qE -- "$2"; then
    PASS=$((PASS + 1))
  else
    printf 'FAIL  %s\n      no write matches: %s\n' "$1" "$2"
    writes | sed 's/^/      /'
    FAIL=$((FAIL + 1))
  fi
}

expect_no_write() {
  if writes | grep -qE -- "$2"; then
    printf 'FAIL  %s\n      a write unexpectedly matches: %s\n' "$1" "$2"
    FAIL=$((FAIL + 1))
  else PASS=$((PASS + 1)); fi
}

Q1='Lifecycle review 2027-Q1'

# --- the real files parse -------------------------------------------
# Today's real exception files, merge keys included, must not trip the
# reader: a shape it cannot read fails here, on the PR. Far in the
# future every entry is due, so a reader that yields nothing shows too.
new_case
TODAY='2099-12-31'
run_case 'real exception files: green' 0 "$REPO_ROOT"
expect_write 'real exception files: entries read' 'title=Review due '

# --- quarterly review -----------------------------------------------
# The quarter is the issue's identity: one per quarter, by title.
new_case
run_case 'quarter: green' 0
expect_writes 'quarter: one write' 1
expect_write 'quarter: new issue' "repos/$REPO/issues "
expect_write 'quarter: titled by the quarter' "title=$Q1 "
expect_write 'quarter: assigned to the maintainer' 'assignees\[\]=vlzware'
expect_write 'quarter: links the checklist' 'body=.*docs/ops/dep-management\.md#quarterly-lifecycle-review'

# Quarter boundaries.
new_case
TODAY='2027-03-31'
run_case 'quarter, last day of Q1: green' 0
expect_write 'quarter, last day of Q1: Q1' "title=$Q1 "
new_case
TODAY='2027-04-01'
run_case 'quarter, first day of Q2: green' 0
expect_write 'quarter, first day of Q2: Q2' 'title=Lifecycle review 2027-Q2 '
new_case
TODAY='2027-12-31'
run_case 'quarter, last day of the year: green' 0
expect_write 'quarter, last day of the year: Q4' 'title=Lifecycle review 2027-Q4 '

# A closed issue is a review done: the quarter is not reminded again.
new_case
reported "$Q1"
run_case 'quarter, reported and closed: green' 0
expect_writes 'quarter, reported and closed: no write' 0

# A look-alike opened by anyone else suppresses nothing.
new_case
reported "$Q1" 'someone' 'open'
run_case 'quarter, look-alike by a person: green' 0
expect_writes 'quarter, look-alike by a person: still opened' 1

# From here on the quarter is reported, so writes are the expiry issues.

# --- expiry: lead time ----------------------------------------------
# Due when it expires within 14 days; a lapsed entry is due too (the
# nightly is already red, the issue says what to do).
new_case
reported "$Q1"
cat > "$ROOT/osv-scanner.toml" <<'EOF'
[[IgnoredVulns]]
id = "GHSA-edge-edge-edge"
effectiveUntil = 2027-01-24
reason = "@vlzware: x"

[[IgnoredVulns]]
id = "GHSA-late-late-late"
effectiveUntil = 2027-01-25
reason = "@vlzware: x"

[[IgnoredVulns]]
id = "GHSA-past-past-past"
effectiveUntil = 2027-01-05
reason = "@vlzware: x"
EOF
run_case 'lead time: green' 0
expect_writes 'lead time: two writes' 2
expect_write 'lead time: day 14 is due' 'title=Review due 2027-01-24: osv-scanner\.toml .*GHSA-edge-edge-edge'
expect_write 'lead time: lapsed is due' 'title=Review due 2027-01-05: osv-scanner\.toml .*GHSA-past-past-past'
expect_no_write 'lead time: day 15 is not due' 'GHSA-late-late-late'
expect_write 'lead time: assigned to the maintainer' 'title=Review due .*assignees\[\]=vlzware'
expect_write 'lead time: asks for the drop condition' 'body=.*drop condition'
expect_write 'lead time: links the allowlist rules' 'body=.*docs/ops/dep-management\.md#allowlist'

# --- expiry: every source -------------------------------------------
# Each file's own id and expiry keys; YAML merge keys resolved; Trivy's
# sections all read. An id scoped to two packages is listed once.
new_case
reported "$Q1"
cat > "$ROOT/.trivyignore.yaml" <<'EOF'
vulnerabilities:
  - id: CVE-2027-0001
    expired_at: 2027-01-20
secrets:
  - id: aws-access-key-id
    expired_at: 2027-01-21
EOF
cat > "$ROOT/.grype.yaml" <<'EOF'
ignore:
  - &base
    vulnerability: CVE-2027-0002
    expires: 2027-01-22
  - <<: *base
    vulnerability: CVE-2027-0003
  - <<: *base
    package:
      name: libcrypto3
EOF
cat > "$ROOT/exception-register.yaml" <<'EOF'
exceptions:
  - covers:
      - npm-override:a>b
      - type-shim:c
    review_by: 2027-01-23
EOF
cat > "$ROOT/release-age-allowlist.json" <<'EOF'
[{"package": "left-pad", "version": "1.3.1", "effectiveUntil": "2027-01-19"}]
EOF
run_case 'every source: green' 0
expect_writes 'every source: one write per file and date' 5
expect_write 'every source: trivy vulnerabilities' 'title=Review due 2027-01-20: \.trivyignore\.yaml .*CVE-2027-0001'
expect_write 'every source: trivy secrets' 'title=Review due 2027-01-21: \.trivyignore\.yaml .*aws-access-key-id'
expect_write 'every source: grype, merge keys resolved' 'title=Review due 2027-01-22: \.grype\.yaml .*CVE-2027-0002.*CVE-2027-0003'
expect_no_write 'every source: grype, an id listed once' 'CVE-2027-0002.*CVE-2027-0002'
expect_write 'every source: register lists its covers' 'title=Review due 2027-01-23: exception-register\.yaml .*npm-override:a>b.*type-shim:c'
expect_write 'every source: register links its section' 'exception-register\.yaml .*docs/ops/dep-management\.md#exception-register'
expect_write 'every source: release-age by package@version' 'title=Review due 2027-01-19: release-age-allowlist\.json .*left-pad@1\.3\.1'
expect_write 'every source: release-age links its section' 'release-age-allowlist\.json .*docs/ops/dep-management\.md#release-age-cooldown'

# --- expiry: dedupe -------------------------------------------------
# File and date are the issue's identity: a reported one is not opened
# again, open or closed; a renewal (new date) is a new one.
new_case
reported 'Review due 2027-01-20: .grype.yaml'
cat > "$ROOT/.grype.yaml" <<'EOF'
ignore:
  - vulnerability: CVE-2027-0002
    expires: 2027-01-20
  - vulnerability: CVE-2027-0003
    expires: 2027-01-21
EOF
run_case 'dedupe: green' 0
expect_writes 'dedupe: reported date skipped, quarter and other date opened' 2
expect_no_write 'dedupe: reported date not reopened' 'title=Review due 2027-01-20'
expect_write 'dedupe: other date opened' 'title=Review due 2027-01-21: \.grype\.yaml '

# --- failures -------------------------------------------------------
# An unreadable file reports nothing: a partial list would read as "the
# rest is not due". Red, so notify.yml raises it.
new_case
echo 'ignore: [' > "$ROOT/.grype.yaml"
run_case 'unparseable file: red' 1
expect_error 'unparseable file: named' '\.grype\.yaml'
expect_writes 'unparseable file: no write' 0

# The validators require every expiry, so an entry read without one
# means this reader's key names drifted: red, or its file stops reminding.
new_case
cat > "$ROOT/.grype.yaml" <<'EOF'
ignore:
  - vulnerability: CVE-2027-0002
    expiry: 2027-01-20
EOF
run_case 'entry without a readable date: red' 1
expect_error 'entry without a readable date: named' '\.grype\.yaml.*CVE-2027-0002'
expect_writes 'entry without a readable date: no write' 0

new_case
rm "$CASE/issues.json"
run_case 'issue list unreadable: red' 1
expect_error 'issue list unreadable: says so' 'Could not read'
expect_writes 'issue list unreadable: no write' 0

# A failed write is named; the others are still tried.
new_case
touch "$CASE/post-fails"
cat > "$ROOT/osv-scanner.toml" <<'EOF'
[[IgnoredVulns]]
id = "GHSA-aaaa-aaaa-aaaa"
effectiveUntil = 2027-01-20
reason = "@vlzware: x"
EOF
run_case 'write fails: red' 1
expect_writes 'write fails: every issue tried' 2
expect_error 'write fails: names the quarter' "$Q1"
expect_error 'write fails: names the expiry' 'Review due 2027-01-20'

new_case
TODAY='2027-13-01'
run_case 'bad TODAY: red' 1
expect_error 'bad TODAY: says so' 'TODAY'

echo
echo "lifecycle-reminders: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
