#!/usr/bin/env bash
#
# Reminds the maintainer of the dependency lifecycle checks nothing else
# triggers (#1185): the quarterly lifecycle review, and exceptions about
# to expire. Contract: docs/ops/dep-management.md § Quarterly lifecycle
# review, § Allowlist, § Exception register.
#
# CONTRACT
#   Reads from the environment:
#     GITHUB_REPOSITORY    owner/repo
#     MAINTAINER           the login to assign
#     TODAY                optional YYYY-MM-DD, default today (UTC)
#     LIFECYCLE_REPO_ROOT  optional, default the repo; the tests' fixture tree
#
#   Opens one issue, assigned to MAINTAINER, for each of:
#     "Lifecycle review <YYYY>-Q<n>"  the current quarter;
#     "Review due <date>: <file>"     the entries of one exception file
#                                     expiring on <date>, when <date> is at
#                                     most DUE_WITHIN_DAYS away (or past).
#   The title is the identity: an issue with it, open or closed, opened by
#   this workflow's token, suppresses it. A look-alike opened by anyone
#   else suppresses nothing. Closing the issue is the acknowledgement; a
#   renewed entry has a new date, so a new title.
#
#   Entry shapes are not validated here: check-allowlist-schema.sh,
#   check-exception-register.sh and check-release-age.mjs gate them. They
#   require every expiry, so an entry read without one means this reader's
#   key names drifted from theirs.
#
# EXIT CODES
#   0  done, opened or not
#   1  TODAY is malformed, an exception file cannot be parsed or has an
#      entry without a readable expiry (nothing is opened: a partial list
#      would read as "the rest is not due"), the
#      issue list cannot be read, or an issue could not be opened (the
#      others are still tried). Red, so notify.yml raises it; every cause
#      has its ::error:: line.

set -euo pipefail

DUE_WITHIN_DAYS=14
BOT_LOGIN='github-actions[bot]'
REPO_ROOT="${LIFECYCLE_REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
TODAY="${TODAY:-$(date -u +%F)}"

: "${GITHUB_REPOSITORY:?}" "${MAINTAINER:?}"
api="repos/${GITHUB_REPOSITORY}"
blob="https://github.com/${GITHUB_REPOSITORY}/blob/main"
doc="${blob}/docs/ops/dep-management.md"

if [[ ! "$TODAY" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || ! date -u -d "$TODAY" > /dev/null 2>&1; then
  echo "::error::TODAY must be a YYYY-MM-DD date, got '${TODAY}'."
  exit 1
fi
month=$((10#${TODAY:5:2}))
quarter_title="Lifecycle review ${TODAY:0:4}-Q$(((month - 1) / 3 + 1))"
due_by=$(date -u -d "${TODAY} + ${DUE_WITHIN_DAYS} days" +%F)

# One JSON line per (file, date) due: {file, date, ids, section}. Each
# source in its own key names (dep-management.md § Allowlist table).
if ! due=$(REPO_ROOT="$REPO_ROOT" DUE_BY="$due_by" python3 - <<'PY'
import json, os, sys, tomllib
from collections import defaultdict
from datetime import date, datetime
from pathlib import Path

import yaml

root = Path(os.environ["REPO_ROOT"])
due_by = date.fromisoformat(os.environ["DUE_BY"])


def as_date(v):
    if isinstance(v, str):
        try:
            return date.fromisoformat(v)
        except ValueError:
            return None
    return v if isinstance(v, date) and not isinstance(v, datetime) else None


def items(entries, id_of, expiry):
    for e in entries if isinstance(entries, list) else []:
        if isinstance(e, dict):
            yield id_of(e), e.get(expiry)


def osv(doc):
    return items(doc.get("IgnoredVulns"), lambda e: e.get("id"), "effectiveUntil")


def trivy(doc):
    for s in ("vulnerabilities", "misconfigurations", "secrets", "licenses"):
        yield from items(doc.get(s), lambda e: e.get("id"), "expired_at")


def grype(doc):
    return items(doc.get("ignore"), lambda e: e.get("vulnerability"), "expires")


def register(doc):
    return items(doc.get("exceptions"), lambda e: ", ".join(map(str, e.get("covers") or [])), "review_by")


def release_age(doc):
    return items(doc, lambda e: f"{e.get('package')}@{e.get('version')}", "effectiveUntil")


SOURCES = [
    ("osv-scanner.toml", lambda t: tomllib.loads(t), osv, "allowlist"),
    (".trivyignore.yaml", yaml.safe_load, trivy, "allowlist"),
    (".grype.yaml", yaml.safe_load, grype, "allowlist"),
    ("exception-register.yaml", yaml.safe_load, register, "exception-register"),
    ("release-age-allowlist.json", json.loads, release_age, "release-age-cooldown"),
]

out, errors = [], []
for name, parse, read, section in SOURCES:
    path = root / name
    if not path.is_file():
        continue
    try:
        doc = parse(path.read_text(encoding="utf-8"))
    except (tomllib.TOMLDecodeError, yaml.YAMLError, json.JSONDecodeError) as e:
        errors.append(f"::error::Cannot parse {name}; nothing opened: {e}".replace("\n", " "))
        continue
    by_date = defaultdict(list)
    for entry_id, expiry in read(doc if doc is not None else {}):
        d = as_date(expiry)
        if d is None:
            # The validators require it: this reader's key names drifted.
            errors.append(f"::error::{name}: no readable expiry on {entry_id}; nothing opened.")
        elif d <= due_by and entry_id not in by_date[d]:
            by_date[d].append(entry_id)
    for d in sorted(by_date):
        out.append(json.dumps({"file": name, "date": d.isoformat(), "ids": by_date[d], "section": section}))

# On failure stdout holds the errors only, for the shell to print.
print("\n".join(errors or out))
sys.exit(1 if errors else 0)
PY
); then
  printf '%s\n' "$due"
  exit 1
fi

if ! reported=$(gh api --paginate "${api}/issues?state=all&creator=github-actions%5Bbot%5D&per_page=100" \
  | jq -cs --arg bot "$BOT_LOGIN" \
    'add // [] | map(select(.pull_request == null and .user.login == $bot) | .title)'); then
  echo "::error::Could not read the reported issues; nothing opened."
  exit 1
fi

failed=0

# open_issue <title> <body>: unless reported already.
open_issue() {
  if jq -e --arg t "$1" 'index($t) != null' <<< "$reported" > /dev/null; then
    echo "::notice::\"$1\" already reported."
  elif gh api -X POST "${api}/issues" -f "title=$1" -f "body=$2" \
    -f "assignees[]=${MAINTAINER}" > /dev/null; then
    echo "::notice::Opened \"$1\" for ${MAINTAINER}"
  else
    echo "::error::Could not open \"$1\"."
    failed=1
  fi
}

open_issue "$quarter_title" \
  "Run [dep-management.md § Quarterly lifecycle review](${doc}#quarterly-lifecycle-review), then close this issue: the closed issue is the record."

while IFS= read -r group; do
  [[ -n "$group" ]] || continue
  title=$(jq -r '"Review due \(.date): \(.file)"' <<< "$group")
  body=$(jq -r --arg blob "$blob" --arg doc "$doc" '
    "Expiring on \(.date) in [`\(.file)`](\($blob)/\(.file)):",
    "",
    (.ids[] | "- `\(.)`"),
    "",
    "Re-check each drop condition, then drop the entry or renew it with a fresh justification ([dep-management.md](\($doc)#\(.section))). A lapsed entry turns CI red."' <<< "$group")
  open_issue "$title" "$body"
done <<< "$due"

exit "$failed"
