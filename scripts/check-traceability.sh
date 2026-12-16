#!/usr/bin/env bash
#
# Traceability check — spec ACs ↔ tests ↔ exceptions (S-ACTR, S-TRAC).
#
# Tests are the test spec: an AC is covered when a test of its tier's
# method names its ID (ADR-0014) — any test for `[crit]` and `[infra]`, an
# e2e spec for `[vis]`. There is no hand-kept matrix.
#
# Inputs:
#   docs/spec/verification.md                AC definitions:
#                                            - **AC-<n>** `[crit|vis|infra]`: …
#   docs/testing/verification-exceptions.md  | AC-<n> | infra | gap | retired | … |
#   every tracked file                       AC references
#
# Fails when:
#   - a definition is malformed (suffix ID, missing tier) or duplicated;
#   - any tracked file cites an AC that is unknown or retired — an ID's
#     meaning never changes and IDs are never reused (#486 B), so a stale
#     reference cannot quietly resolve to a different requirement — or
#     cites a range of ACs instead of listing each;
#   - a defined AC is not covered and has no `infra`/`gap` row;
#   - an exception row is stale or inconsistent: `gap`/`infra` for an AC
#     now covered, `infra` for a non-[infra] AC, `retired` for a defined
#     one, a duplicate row, an unknown status.
#
# Coverage: an ID in a test, describe or step name in a JS/TS test file
# (`*.test.*`, `*.spec.*`), as scripts/lib/test-name-citations.mjs parses
# it; e2e spec: `e2e/**/*.spec.*`, except the opt-in demo recordings. Any
# other citation — a comment, an assertion message, an `it.each` row, a
# shell self-test — must resolve but is not coverage (#1210). A component
# test may name a `[vis]` AC as the PR-time regression catch, not
# coverage: E2E runs nightly, off the PR gate.
#
# Ratchet (#1153): these counts must equal scripts/traceability-baseline.txt;
# a PR that moves one runs `--update`, so the diff shows the direction:
#   acs.<tier>                     defined ACs per tier
#   acs.cited-from-several-layers  ACs named by tests of two or more layers
#   test-files.citing-no-reason    JS/TS test files whose names cite neither
#                                  an AC nor an issue (`#<n>`) — an
#                                  ARCHITECTURE.md rule as the reason is
#                                  not detected
#   test-lines.<layer>             lines of test files and helpers
# Layers: e2e, server, component (src/ui, src/hooks), src-other, scripts,
# other. Test files and helpers: `__tests__/`, `*.test.*`, `*.spec.*`,
# `e2e/`, `src/test/` — not the vendored `src/test/en16931/`. Demo
# recordings count as lines, not as a layer citing an AC.
#
# Exit 0 = clean, 1 = findings, 2 = usage. $TRACEABILITY_ROOT overrides
# the repo root (used by the self-test).
#
# Usage:
#   bash scripts/check-traceability.sh [--update]
#     --update  rewrite the baseline to the current counts, then check the rest

set -euo pipefail
export LC_ALL=C

update=false
case "${1:-}" in
  "") ;;
  --update) update=true ;;
  *)
    echo "usage: $0 [--update]" >&2
    exit 2
    ;;
esac

NAMES="$(cd "$(dirname "$0")" && pwd)/lib/test-name-citations.mjs"
ROOT="${TRACEABILITY_ROOT:-$(git rev-parse --show-toplevel)}"
cd "$ROOT"

SPEC="docs/spec/verification.md"
EXC="docs/testing/verification-exceptions.md"
BASE="scripts/traceability-baseline.txt"
# Carry AC IDs as fixtures or as the retirement record, not as references.
NOT_REFERENCES=("$EXC" scripts/check-traceability.sh scripts/__tests__/check-traceability.test.sh)

errors=()
declare -A tier_of=() status_of=() covered=() e2e_cited=() layers_of=()
# DEMO_TESTS in playwright.config.ts — opt-in recordings, not in the nightly.
demo_re='demo-.*\.spec\.ts'

# --- Definitions ---------------------------------------------------------
def_re='^- \*\*(AC-[0-9]+)\*\* `\[(crit|vis|infra)\]`'
while IFS= read -r line; do
  if [[ "$line" =~ $def_re ]]; then
    id="${BASH_REMATCH[1]}"
    [[ -n "${tier_of[$id]:-}" ]] && errors+=("$SPEC: $id defined twice")
    tier_of[$id]="${BASH_REMATCH[2]}"
  else
    errors+=("$SPEC: malformed definition (suffix ID or missing tier): ${line:0:80}")
  fi
done < <(grep -E '^- \*\*AC-' "$SPEC" || true)

# --- Exceptions ----------------------------------------------------------
if [[ ! -f "$EXC" ]]; then
  errors+=("$EXC: missing")
else
  while IFS='|' read -r _ id status _; do
    id="${id// /}"
    status="${status// /}"
    if [[ ! "$id" =~ ^AC-[0-9]+$ ]]; then
      errors+=("$EXC: malformed ID '$id'")
      continue
    fi
    [[ -n "${status_of[$id]:-}" ]] && errors+=("$EXC: $id listed twice")
    status_of[$id]="$status"
    case "$status" in
      infra)
        [[ "${tier_of[$id]:-}" == infra ]] ||
          errors+=("$EXC: $id is 'infra' but not a defined [infra] AC")
        ;;
      gap)
        [[ -n "${tier_of[$id]:-}" ]] || errors+=("$EXC: $id is 'gap' but not defined")
        ;;
      retired)
        [[ -z "${tier_of[$id]:-}" ]] || errors+=("$EXC: $id is 'retired' but still defined")
        ;;
      *)
        errors+=("$EXC: $id has unknown status '$status'")
        ;;
    esac
  done < <(grep -E '^\| *AC-' "$EXC" || true)
fi

# --- References ----------------------------------------------------------
exclude=()
for f in "${NOT_REFERENCES[@]}"; do exclude+=(-e "$f"); done

while IFS=: read -r file id; do
  if [[ -n "${tier_of[$id]:-}" ]]; then
    continue
  elif [[ "${status_of[$id]:-}" == retired ]]; then
    errors+=("$file: cites retired $id")
  else
    errors+=("$file: cites unknown $id")
  fi
done < <(git ls-files -z | grep -zvxF "${exclude[@]}" |
  xargs -0 grep -oHIP '\bAC-\d+[a-z]?\b' 2>/dev/null | sort -u || true)

# A range (`AC-189..AC-193`, `AC-502–504`) hides every ID but the first
# from the checks above — including a retired one inside it.
while IFS= read -r hit; do
  errors+=("${hit%%:*}: AC range '${hit#*:}' — list each ID")
done < <(git ls-files -z | grep -zvxF "${exclude[@]}" |
  xargs -0 grep -oHIP '\bAC-\d+\s*(\.\.|–|—|-)\s*(AC-)?\d+\b' 2>/dev/null | sort -u || true)

# --- Coverage ------------------------------------------------------------
# Captured, not streamed: a parser failure must fail the check, and a
# process substitution's exit status is lost.
mapfile -d '' test_files < <(git ls-files -z | grep -zE '\.(test|spec)\.[cm]?[jt]sx?$' || true)
names=""
((${#test_files[@]} > 0)) && names="$(node "$NAMES" "${test_files[@]}")"
# Test layer of a path; the ratchet counts per layer.
layer_of() {
  case "$1" in
    e2e/*) echo e2e ;;
    src/server/*) echo server ;;
    src/ui/* | src/hooks/*) echo component ;;
    src/*) echo src-other ;;
    scripts/*) echo scripts ;;
    *) echo other ;;
  esac
}

declare -A citing_reason=()
while IFS=: read -r file id; do
  [[ -n "$id" ]] && citing_reason[$file]=1
  [[ -n "$id" && -n "${tier_of[$id]:-}" ]] || continue # none, unknown or retired: reported above
  covered[$id]=1
  [[ "$file" =~ $demo_re ]] && continue
  [[ "$file" == e2e/*.spec.* ]] && e2e_cited[$id]=1
  layer="$(layer_of "$file")"
  [[ " ${layers_of[$id]:-} " == *" $layer "* ]] || layers_of[$id]+=" $layer"
done <<<"$names"

for id in "${!tier_of[@]}"; do
  status="${status_of[$id]:-}"
  if [[ "${tier_of[$id]}" == vis ]]; then
    is_covered="${e2e_cited[$id]:-}" by="an e2e spec" none="[vis] cited by no e2e spec"
  else
    is_covered="${covered[$id]:-}" by="a test" none="cited by no test"
  fi
  if [[ -n "$is_covered" ]]; then
    [[ "$status" == infra || "$status" == gap ]] &&
      errors+=("$EXC: $id is '$status' but $by cites it — drop the row")
  elif [[ "$status" != infra && "$status" != gap ]]; then
    errors+=("$id: $none and has no exception row")
  fi
done

# --- Numbering -----------------------------------------------------------
# Every number up to the highest ID is defined or retired, so a free
# number can never be handed out again: new IDs are max + 1.
max=0
for id in "${!tier_of[@]}" "${!status_of[@]}"; do
  n="${id#AC-}"
  ((n > max)) && max="$n"
done
for ((n = 1; n <= max; n++)); do
  [[ -z "${tier_of[AC-$n]:-}" && "${status_of[AC-$n]:-}" != retired ]] &&
    errors+=("AC-$n: neither defined nor retired — IDs are never reused")
done

# --- Ratchet -------------------------------------------------------------
declare -A count=()
bump() { count[$1]=$((${count[$1]} + ${2:-1})); }
for key in acs.crit acs.vis acs.infra acs.cited-from-several-layers test-files.citing-no-reason \
  test-lines.{e2e,server,component,src-other,scripts,other}; do
  count[$key]=0
done
for id in "${!tier_of[@]}"; do
  bump "acs.${tier_of[$id]}"
done
for id in "${!layers_of[@]}"; do
  read -ra layers <<<"${layers_of[$id]}"
  ((${#layers[@]} > 1)) && bump acs.cited-from-several-layers
done
for file in "${test_files[@]}"; do
  [[ -n "${citing_reason[$file]:-}" ]] || bump test-files.citing-no-reason
done
# `grep -c ''` counts lines, the last one without a newline too; `-I`
# counts a binary fixture as 0.
while IFS=: read -r file lines; do
  bump "test-lines.$(layer_of "$file")" "$lines"
done < <(git ls-files -z | grep -zE '(^|/)__tests__/|\.(test|spec)\.[cm]?[jt]sx?$|^e2e/|^src/test/' |
  grep -zv '^src/test/en16931/' | xargs -0 -r grep -cHI '' || true)

if $update; then
  mkdir -p "$(dirname "$BASE")"
  {
    echo "# Generated by \`bash scripts/check-traceability.sh --update\` — see its header."
    for key in "${!count[@]}"; do echo "$key ${count[$key]}"; done | sort
  } >"$BASE"
fi

ratchet=false rose=false
if [[ ! -f "$BASE" ]]; then
  errors+=("$BASE: missing")
  ratchet=true
else
  declare -A baseline=()
  while read -r key value; do
    [[ -z "$key" || "$key" == \#* ]] && continue
    if [[ -z "${count[$key]:-}" ]]; then
      errors+=("$BASE: unknown count '$key'")
      ratchet=true
    else
      baseline[$key]="$value"
    fi
  done <"$BASE"
  for key in "${!count[@]}"; do
    was="${baseline[$key]:-}"
    now="${count[$key]}"
    if [[ -z "$was" ]]; then
      errors+=("$BASE: no value for $key")
      ratchet=true
    elif ((now > was)); then
      errors+=("$BASE: $key rose from $was to $now")
      ratchet=true rose=true
    elif ((now < was)); then
      errors+=("$BASE: $key fell from $was to $now")
      ratchet=true
    fi
  done
fi

# --- Report --------------------------------------------------------------
if ((${#errors[@]} > 0)); then
  echo "Traceability check FAILED — ${#errors[@]} finding(s):" >&2
  printf '%s\n' "${errors[@]}" | sort | sed 's/^/  - /' >&2
  if $rose; then
    cat >&2 <<EOF
A fix for a failure mode of an existing rule is a regression test citing its issue, not a new AC (T-NEED, S-NDET).
A test covers what no other test covers (T-SSOT). If a rise is still right, say why in the PR.
EOF
  fi
  $ratchet && echo "Baseline: bash scripts/check-traceability.sh --update" >&2
  exit 1
fi
echo "✓ Traceability clean — ${#tier_of[@]} ACs, ${#covered[@]} cited by tests, ${#e2e_cited[@]} by e2e specs."
