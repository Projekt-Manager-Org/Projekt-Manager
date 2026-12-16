#!/usr/bin/env bash
#
# Scenario tests for scripts/check-traceability.sh.
#
# Each case builds a throwaway git repository — a spec, an exceptions
# file, a test, an e2e spec, a source file — points the check at it via
# $TRACEABILITY_ROOT, mutates one thing, and asserts the exit code.
#
# The must-FAIL cases carry the weight: a reference that resolves to a
# retired or unknown AC is exactly the drift the hand-kept matrix let
# through (AC-255–258 cited by tests long after the spec dropped them).
#
# Exits 0 when every case matches its expected code; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/check-traceability.test.sh

set -u

CHECK="$(cd "$(dirname "$0")/.." && pwd)/check-traceability.sh"

if [[ ! -f "$CHECK" ]]; then
  echo "ERROR: $CHECK not found." >&2
  exit 2
fi

# stage() runs in a `$(…)` subshell, so fixture dirs are recorded in a
# file — an array appended there would never reach the trap.
TMP_LIST="$(mktemp)"
# shellcheck disable=SC2317  # invoked via `trap cleanup EXIT`
cleanup() {
  local d
  while IFS= read -r d; do
    [[ -n "$d" && -d "$d" ]] && rm -rf "$d"
  done <"$TMP_LIST"
  rm -f "$TMP_LIST"
}
trap cleanup EXIT

# A consistent fixture: every defined AC is covered by a test or listed
# as an exception, and every reference resolves.
#   AC-1 [crit]  — unit test
#   AC-2 [vis]   — e2e spec
#   AC-3 [infra] — exception: infra
#   AC-4 [vis]   — exception: gap
#   AC-5         — retired
stage() {
  local d
  d="$(mktemp -d)"
  echo "$d" >>"$TMP_LIST"
  mkdir -p "$d/docs/spec" "$d/docs/testing" "$d/src/__tests__" "$d/e2e"
  cat >"$d/docs/spec/verification.md" <<'EOF'
# Verification

- **AC-1** `[crit]`: The system persists a project.
- **AC-2** `[vis]`: The board shows nine columns. See [AC-1](#x).
- **AC-3** `[infra]`: The image builds in CI.
- **AC-4** `[vis]`: The card shows its age.
EOF
  cat >"$d/docs/testing/verification-exceptions.md" <<'EOF'
| AC | Status | Verified by / missing |
| --- | --- | --- |
| AC-3 | infra | CI `docker` job |
| AC-4 | gap | needs an e2e with an aged card |
| AC-5 | retired | — |
EOF
  printf "describe('AC-1: persists', () => {});\n" >"$d/src/__tests__/project.test.ts"
  printf "test('AC-2: nine columns', () => {});\n" >"$d/e2e/kanban.spec.ts"
  printf '// Persistence path (AC-1).\n' >"$d/src/project.ts"
  git -C "$d" init --quiet
  git -C "$d" add -A >/dev/null 2>&1
  echo "$d"
}

# Appends a line to a fixture file and stages it.
add_line() {
  local dir="$1" file="$2" line="$3"
  mkdir -p "$(dirname "$dir/$file")"
  printf '%s\n' "$line" >>"$dir/$file"
  git -C "$dir" add "$file" >/dev/null 2>&1
}

pass=0
fail=0
failures=()
# Cases outside the ratchet section rewrite the baseline first, so the
# fixture changes they make are judged by the other checks alone.
ARGS=(--update)

# A must-FAIL case also names the finding it expects, so a failure for an
# unrelated reason does not pass it.
assert_case() {
  local expected="$1" label="$2" dir="$3" finding="${4:-}"
  local actual out
  out="$(TRACEABILITY_ROOT="$dir" bash "$CHECK" "${ARGS[@]}" 2>&1)"
  actual=$?
  if [[ -n "$finding" && "$out" != *"$finding"* ]]; then
    fail=$((fail + 1))
    failures+=("$label: finding '$finding' not reported")
    echo "  FAIL — $label (finding '$finding' not reported)"
  elif [[ "$actual" == "$expected" ]]; then
    pass=$((pass + 1))
    echo "  PASS — $label (exit $actual)"
  else
    fail=$((fail + 1))
    failures+=("$label: expected $expected, got $actual")
    echo "  FAIL — $label (expected $expected, got $actual)"
  fi
}

SPEC=docs/spec/verification.md
EXC=docs/testing/verification-exceptions.md

echo "Case: a consistent fixture"
assert_case 0 "baseline fixture" "$(stage)"

echo "Case: a reference that does not resolve"
d="$(stage)"
add_line "$d" src/__tests__/project.test.ts "it('AC-9: unknown', () => {});"
assert_case 1 "test cites an unknown AC" "$d" "project.test.ts: cites unknown AC-9"
d="$(stage)"
add_line "$d" src/project.ts "// see AC-9"
assert_case 1 "code comment cites an unknown AC" "$d" "project.ts: cites unknown AC-9"
d="$(stage)"
add_line "$d" ARCHITECTURE.md "Upload rules: AC-9."
assert_case 1 "doc cites an unknown AC" "$d" "ARCHITECTURE.md: cites unknown AC-9"
d="$(stage)"
add_line "$d" src/project.ts "// superseded behavior, AC-5"
assert_case 1 "code cites a retired AC" "$d" "project.ts: cites retired AC-5"
d="$(stage)"
add_line "$d" src/project.ts "// AC-1a carve-out"
assert_case 1 "suffix reference does not resolve to its base" "$d" "cites unknown AC-1a"
d="$(stage)"
add_line "$d" src/__tests__/project.test.ts "it('AC-5: old behavior', () => {});"
assert_case 1 "test cites a retired AC" "$d" "project.test.ts: cites retired AC-5"
d="$(stage)"
add_line "$d" src/project.ts "// covered by AC-4..AC-6"
assert_case 1 "range spanning a retired AC" "$d" "AC range 'AC-4..AC-6'"
d="$(stage)"
add_line "$d" src/project.ts "// AC-1–3"
assert_case 1 "range with a bare upper bound" "$d" "AC range 'AC-1–3'"

echo "Case: lookalike tokens are not references"
d="$(stage)"
add_line "$d" src/project.ts "// MAC-99 and PAC-12 are not AC IDs"
assert_case 0 "AC- inside a longer word" "$d"
d="$(stage)"
printf '// AC-9\n' >"$d/src/untracked.ts"
assert_case 0 "untracked file is ignored" "$d"

echo "Case: definitions"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-6a** `[crit]`: A suffixed ID.'
assert_case 1 "suffix ID defined" "$d" "malformed definition"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-1** `[crit]`: Defined twice.'
assert_case 1 "duplicate definition" "$d" "AC-1 defined twice"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-6**: No tier marker.'
add_line "$d" src/__tests__/project.test.ts "it('AC-6', () => {});"
assert_case 1 "definition without a tier marker" "$d" "malformed definition"

echo "Case: coverage"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-6** `[crit]`: Nobody tests this.'
assert_case 1 "AC neither tested nor excepted" "$d" "AC-6: cited by no test"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-6** `[crit]`: Only code mentions this.'
add_line "$d" src/project.ts "// AC-6"
assert_case 1 "a code comment is not coverage" "$d" "AC-6: cited by no test"

echo "Case: coverage is a citation in a test, describe or step name"
# A mention elsewhere in a test file cannot show that a test verifies the
# AC (#1210): the comment may sit above an unrelated test.
not_covered() {
  local label="$1" file="$2" content="$3" d
  d="$(stage)"
  add_line "$d" "$SPEC" '- **AC-6** `[crit]`: The system keeps a draft.'
  add_line "$d" "$file" "$content"
  assert_case 1 "$label" "$d" "AC-6: cited by no test"
}
covered() {
  local label="$1" file="$2" content="$3" d
  d="$(stage)"
  add_line "$d" "$SPEC" '- **AC-6** `[crit]`: The system keeps a draft.'
  add_line "$d" "$file" "$content"
  assert_case 0 "$label" "$d"
}
T=src/__tests__/draft.test.ts
not_covered "a comment line in a test file" "$T" $'// AC-6\nit(\'keeps a draft\', () => {});'
not_covered "a trailing comment in a test" "$T" "it('keeps a draft', () => { expect(1).toBe(1); // AC-6
});"
not_covered "a file-header block comment" "$T" $'/**\n * Covers AC-6.\n */\nit(\'keeps a draft\', () => {});'
not_covered "an assertion message" "$T" "it('keeps a draft', () => { expect(1, 'AC-6').toBe(1); });"
not_covered "an it.each table row" "$T" "it.each([['AC-6: a draft', 1]])('keeps %s', () => {});"
not_covered "a shell self-test" scripts/__tests__/draft.test.sh "# AC-6"
# Named, but nothing runs or verifies it.
not_covered "an it.todo name" "$T" "it.todo('AC-6: keeps a draft');"
not_covered "a skipped describe name" "$T" "describe.skip('AC-6: drafts', () => {});"
not_covered "a test.fixme name" e2e/draft.spec.ts "test.fixme('AC-6 keeps a draft', async () => {});"
not_covered "a hook title" e2e/draft.spec.ts "test.beforeAll('AC-6 seed', async () => {});"
covered "an it name" "$T" "it('AC-6: keeps a draft', () => {});"
covered "a describe name" "$T" "describe('AC-6: drafts', () => { it('keeps one', () => {}); });"
covered "a test.step name" e2e/draft.spec.ts "test('drafts', async () => { await test.step('AC-6 keeps a draft', async () => {}); });"
covered "a chained describe name" e2e/draft.spec.ts "test.describe.serial('AC-6 drafts', () => {});"
covered "a describe.each name" "$T" "describe.each([[1]])('AC-6: draft %s', () => {});"
covered "a name on its own line" "$T" $'it(\n  \'AC-6: keeps a draft\',\n  () => {},\n);'
covered "a template-literal name" "$T" 'it(`AC-6: keeps ${"a"} draft`, () => {});'
covered "a name in a .tsx test" src/__tests__/Draft.test.tsx "it('AC-6: keeps a draft', () => { render(<Draft />); });"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-6** `[vis]`: The card shows its state.'
add_line "$d" e2e/card.spec.ts $'// AC-6\ntest(\'shows the state\', async () => {});'
assert_case 1 "a comment in an e2e spec is not [vis] coverage" "$d" "AC-6: [vis] cited by no e2e spec"

echo "Case: [vis] coverage is an e2e spec"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-6** `[vis]`: The card shows its state.'
add_line "$d" src/__tests__/card.test.tsx "it('AC-6: state', () => {});"
assert_case 1 "a component test is not [vis] coverage" "$d" "AC-6: [vis] cited by no e2e spec"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-6** `[vis]`: The card shows its state.'
add_line "$d" src/__tests__/card.spec.tsx "it('AC-6: state', () => {});"
assert_case 1 "a spec outside e2e/ is not [vis] coverage" "$d" "AC-6: [vis] cited by no e2e spec"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-6** `[vis]`: The card shows its state.'
add_line "$d" e2e/board/demo-01-intake.spec.ts "test('AC-6: state', () => {});"
assert_case 1 "a demo recording is not [vis] coverage" "$d" "AC-6: [vis] cited by no e2e spec"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-6** `[vis]`: The card shows its state.'
add_line "$d" e2e/board/card.spec.ts "test('AC-6: state', () => {});"
assert_case 0 "an e2e spec in a subdirectory is [vis] coverage" "$d"
d="$(stage)"
add_line "$d" src/__tests__/card.test.tsx "it('AC-4: age', () => {});"
assert_case 0 "a component test beside a [vis] gap row" "$d"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-6** `[crit]`: Only an e2e covers this.'
add_line "$d" e2e/kanban.spec.ts "test('AC-6: persists', () => {});"
assert_case 0 "an e2e spec still covers a [crit] AC" "$d"

d="$(stage)"
printf "it('persists', () => {});\n" >"$d/src/__tests__/project.test.ts"
printf "test('nine columns', () => {});\n" >"$d/e2e/kanban.spec.ts"
add_line "$d" "$EXC" "| AC-1 | gap | needs a test |"
add_line "$d" "$EXC" "| AC-2 | gap | needs an e2e |"
assert_case 0 "no test name cites an AC" "$d"

echo "Case: exceptions"
d="$(stage)"
git -C "$d" rm --quiet --force "$EXC"
assert_case 1 "exceptions file missing" "$d" "verification-exceptions.md: missing"
d="$(stage)"
add_line "$d" src/__tests__/image.test.ts "it('AC-3: builds', () => {});"
assert_case 1 "infra row for an AC a test now covers" "$d" "AC-3 is 'infra' but a test cites it"
d="$(stage)"
add_line "$d" e2e/kanban.spec.ts "test('AC-4: age', () => {});"
assert_case 1 "gap row for a [vis] AC an e2e spec now covers" "$d" "AC-4 is 'gap' but an e2e spec cites it"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-6** `[crit]`: Not tested yet.'
add_line "$d" "$EXC" "| AC-6 | gap | needs a server test |"
add_line "$d" src/__tests__/project.test.ts "it('AC-6', () => {});"
assert_case 1 "gap row for a [crit] AC a test now covers" "$d" "AC-6 is 'gap' but a test cites it"
d="$(stage)"
add_line "$d" "$EXC" "| AC-1 | infra | not really |"
assert_case 1 "infra row for a non-infra AC" "$d" "AC-1 is 'infra' but not a defined [infra] AC"
d="$(stage)"
add_line "$d" "$EXC" "| AC-1 | retired | — |"
assert_case 1 "retired row for a defined AC" "$d" "AC-1 is 'retired' but still defined"
d="$(stage)"
add_line "$d" "$EXC" "| AC-9 | gap | needs a test |"
assert_case 1 "gap row for an undefined AC" "$d" "AC-9 is 'gap' but not defined"
d="$(stage)"
add_line "$d" "$EXC" "| AC-4 | gap | listed twice |"
assert_case 1 "duplicate exception row" "$d" "AC-4 listed twice"
d="$(stage)"
add_line "$d" "$EXC" "| AC-6 | later | unknown status |"
assert_case 1 "unknown exception status" "$d" "unknown status 'later'"

echo "Case: numbering"
d="$(stage)"
add_line "$d" "$SPEC" '- **AC-7** `[crit]`: Skips AC-6.'
add_line "$d" src/__tests__/project.test.ts "it('AC-7', () => {});"
assert_case 1 "a free number below the highest ID" "$d" "AC-6: neither defined nor retired"
d="$(stage)"
add_line "$d" "$EXC" "| AC-6 | retired | — |"
add_line "$d" "$SPEC" '- **AC-7** `[crit]`: Follows a retired number.'
add_line "$d" src/__tests__/project.test.ts "it('AC-7', () => {});"
assert_case 0 "a retired number below the highest ID" "$d"

echo "Case: ratchet (#1153)"
# The counts are written out by hand: a baseline the check generated
# would agree with any miscount.
ARGS=()
BASE=scripts/traceability-baseline.txt
write_baseline() {
  local dir="$1"
  mkdir -p "$dir/scripts"
  cat >"$dir/$BASE"
}
fixture_baseline() {
  write_baseline "$1" <<'EOF'
# fixture
acs.cited-from-several-layers 0
acs.crit 1
acs.infra 1
acs.vis 2
test-files.citing-no-reason 0
test-lines.component 0
test-lines.e2e 1
test-lines.other 0
test-lines.scripts 0
test-lines.server 0
test-lines.src-other 1
EOF
}
d="$(stage)"
fixture_baseline "$d"
assert_case 0 "baseline matches the fixture" "$d"

d="$(stage)"
add_line "$d" src/server/__tests__/projects.test.ts "it('AC-1: stores', () => {});"
add_line "$d" src/ui/__tests__/Board.test.tsx "it('renders', () => {});"
add_line "$d" src/hooks/__tests__/useBoard.test.ts "it('loads', () => {});"
for _ in 1 2 3 4 5; do add_line "$d" src/test/setup.ts "export {};"; done
add_line "$d" src/test/en16931/rules.xsl "<xsl/>"
add_line "$d" src/test/en16931/rules.xsl "<xsl/>"
add_line "$d" scripts/__tests__/check.test.sh "# AC-1"
add_line "$d" scripts/__tests__/check.test.sh "true"
add_line "$d" eslint-rules/__tests__/rule.test.mjs "it('flags a raw write (#12)', () => {});"
for _ in 1 2 3 4; do add_line "$d" eslint-rules/__tests__/rule.test.mjs "// fixture"; done
add_line "$d" e2e/helpers/login.ts "export {};"
add_line "$d" e2e/helpers/login.ts "export {};"
add_line "$d" e2e/board/demo-01-intake.spec.ts "test('AC-2: intake', () => {});"
add_line "$d" src/ui/__tests__/Card.test.tsx "it('AC-2: state', () => {});"
write_baseline "$d" <<'EOF'
acs.cited-from-several-layers 2
acs.crit 1
acs.infra 1
acs.vis 2
test-files.citing-no-reason 2
test-lines.component 3
test-lines.e2e 4
test-lines.other 5
test-lines.scripts 2
test-lines.server 1
test-lines.src-other 6
EOF
assert_case 0 "each layer counted; an issue is a reason; vendored XSLT left out" "$d"

d="$(stage)"
add_line "$d" e2e/board/demo-01-intake.spec.ts "test('AC-1: intake', () => {});"
fixture_baseline "$d"
sed -i 's/^test-lines.e2e 1$/test-lines.e2e 2/' "$d/$BASE"
assert_case 0 "a demo recording is not a second layer" "$d"

d="$(stage)"
fixture_baseline "$d"
add_line "$d" src/__tests__/project.test.ts "it('persists twice', () => {});"
assert_case 1 "test lines above the baseline" "$d" "test-lines.src-other rose from 1 to 2"

d="$(stage)"
fixture_baseline "$d"
add_line "$d" "$SPEC" '- **AC-6** `[crit]`: A fix restates a rule.'
add_line "$d" src/__tests__/project.test.ts "it('AC-6: restated', () => {});"
sed -i 's/^test-lines.src-other 1$/test-lines.src-other 2/' "$d/$BASE"
assert_case 1 "a new AC states the rule" "$d" "regression test citing its issue, not a new AC"

d="$(stage)"
fixture_baseline "$d"
sed -i 's/^test-lines.e2e 1$/test-lines.e2e 2/' "$d/$BASE"
assert_case 1 "a count below the baseline" "$d" "test-lines.e2e fell from 2 to 1"
assert_case 1 "a count below the baseline names --update" "$d" "Baseline: bash scripts/check-traceability.sh --update"

d="$(stage)"
assert_case 1 "baseline missing" "$d" "$BASE: missing"

d="$(stage)"
fixture_baseline "$d"
sed -i '/^acs.vis /d' "$d/$BASE"
assert_case 1 "baseline lacks a count" "$d" "$BASE: no value for acs.vis"

d="$(stage)"
fixture_baseline "$d"
printf 'acs.legacy 3\n' >>"$d/$BASE"
assert_case 1 "baseline has an unknown count" "$d" "$BASE: unknown count 'acs.legacy'"

d="$(stage)"
add_line "$d" src/__tests__/project.test.ts "it('persists twice', () => {});"
TRACEABILITY_ROOT="$d" bash "$CHECK" --update >/dev/null 2>&1
assert_case 0 "--update writes a baseline the next run accepts" "$d"

echo
echo "Passed: $pass, failed: $fail"
if ((fail > 0)); then
  printf '  - %s\n' "${failures[@]}"
  exit 1
fi
