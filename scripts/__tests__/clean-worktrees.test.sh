#!/usr/bin/env bash
#
# Scenario tests for the dev cleanup (#1418): scripts/clean-worktrees.sh and
# .husky/post-merge.
#
# git is real. `gh` is a stub that knows the merged PRs.
#
# Exits 0 when every case matches; 1 otherwise.
#
# Usage:
#   bash scripts/__tests__/clean-worktrees.test.sh

set -u

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP_ROOT="$(cd "$(mktemp -d)" && pwd -P)"
busy_pid=""
idle_pid=""

cleanup() {
  [[ -z "$busy_pid" ]] || kill "$busy_pid" "$idle_pid" 2>/dev/null
  chmod -R u+w "$TMP_ROOT"
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

# shellcheck source=scripts/__tests__/lib/checkout-sandbox.sh
. "$REPO_ROOT/scripts/__tests__/lib/checkout-sandbox.sh"
sandbox_env "$TMP_ROOT"

# Prints the commits of the branch's merged PR, like the real `--jq`.
export MERGED="$TMP_ROOT/merged-prs" GH_DOWN=0
mkdir "$MERGED"
cat >"$TMP_ROOT/bin/gh" <<'STUB'
#!/usr/bin/env bash
[[ "$GH_DOWN" == 0 ]] || { echo "error connecting to api.github.com" >&2; exit 1; }
[[ "$*" == "pr list --head "*" --state merged "* ]] || { echo "unexpected: gh $*" >&2; exit 64; }
cat "$MERGED/${4//\//_}" 2>/dev/null || true
STUB
chmod +x "$TMP_ROOT/bin/gh"

FIRST="$TMP_ROOT/first-checkout"
make_checkout "$FIRST"
git init -q --bare -b main "$TMP_ROOT/origin.git"
git -C "$FIRST" remote add origin "$TMP_ROOT/origin.git"
git -C "$FIRST" push -q -u origin main

pass=0
fail=0
out=""

check() {
  local label="$1"
  shift
  if "$@"; then
    pass=$((pass + 1))
    echo "  PASS — $label"
  else
    fail=$((fail + 1))
    echo "  FAIL — $label"
    sed 's/^/      | /' <<<"$out"
  fi
}

# Worktrees live outside the repository: their place must not matter.
path_of() { echo "$TMP_ROOT/elsewhere/$1"; }
# worktree <name> — on branch fix/<name>, without a commit of its own.
worktree() { git -C "$FIRST" worktree add -q -b "fix/$1" "$(path_of "$1")" main; }
commit() { git -C "$(path_of "$1")" commit -q --allow-empty -m "$2"; }
# merge_pr <name> — its commits so far were squash-merged.
merge_pr() { git -C "$FIRST" rev-list "main..fix/$1" >"$MERGED/fix_$1"; }
clean() { out="$(cd "$FIRST" && bash scripts/clean-worktrees.sh 2>&1 </dev/null)"; }

# shellcheck disable=SC2317  # called through check
removed() { [[ ! -e "$(path_of "$1")" ]] && ! git -C "$FIRST" rev-parse -q --verify "fix/$1" >/dev/null; }
# shellcheck disable=SC2317  # called through check
kept() { [[ -d "$(path_of "$1")" ]] && git -C "$FIRST" rev-parse -q --verify "fix/$1" >/dev/null; }
# shellcheck disable=SC2317  # called through check
says() { [[ "$out" == *"$1"* ]]; }
# shellcheck disable=SC2317  # called through check
silent_on() { [[ "$out" != *"$1"* ]]; }

echo "Preparing worktrees"
for name in merged unmerged dirty extended busy notes outer stuck; do
  worktree "$name"
  commit "$name" work
  merge_pr "$name"
done
rm "$MERGED/fix_unmerged"
echo note >"$(path_of dirty)/note.txt"
commit extended "after the merge"
mkdir -p "$(path_of notes)/docs/wip" "$(path_of stuck)/node_modules/locked"
echo draft >"$(path_of notes)/docs/wip/draft.md"
git -C "$FIRST" worktree add -q -b fix/inner "$(path_of outer)/.claude/worktrees/inner" main
git -C "$(path_of outer)/.claude/worktrees/inner" commit -q --allow-empty -m work
touch "$(path_of stuck)/node_modules/locked/file"
chmod a-w "$(path_of stuck)/node_modules/locked"
(cd "$(path_of busy)" && exec sleep 600) &
busy_pid=$!
# An open but idle session of the Claude app.
cp "$(command -v sleep)" "$TMP_ROOT/bin/claude"
(cd "$(path_of merged)" && exec "$TMP_ROOT/bin/claude" 600) &
idle_pid=$!
# A merged branch git refuses to delete; it sorts before the others.
git -C "$FIRST" worktree add -q --detach "$(path_of rebasing)" fix/merged
git -C "$FIRST" branch fix/a-rebasing fix/merged
cp "$MERGED/fix_merged" "$MERGED/fix_a-rebasing"
rebase_dir="$(git -C "$(path_of rebasing)" rev-parse --absolute-git-dir)/rebase-merge"
mkdir "$rebase_dir"
echo refs/heads/fix/a-rebasing >"$rebase_dir/head-name"
git -C "$FIRST" branch fix/no-worktree fix/merged
cp "$MERGED/fix_merged" "$MERGED/fix_no-worktree"

echo "Case: GitHub cannot be reached"
GH_DOWN=1 clean
check "fails and says so" test $? -ne 0 -a -n "$(grep api.github.com <<<"$out")"
check "keeps a merged worktree" kept merged

echo "Case: git pull on another branch"
git clone -q "$TMP_ROOT/origin.git" "$TMP_ROOT/pusher"
push_to_main() { git -C "$TMP_ROOT/pusher" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -q --allow-empty -m "$1" && git -C "$TMP_ROOT/pusher" push -q origin main; }
git -C "$FIRST" config core.hooksPath .husky
git -C "$FIRST" switch -q -c fix/current
push_to_main one
out="$(git -C "$FIRST" pull -q --no-rebase origin main 2>&1)"
check "leaves everything alone" kept merged
git -C "$FIRST" switch -q main
git -C "$FIRST" branch -q -D fix/current

echo "Case: git pull on main"
worktree fresh
git -C "$FIRST" branch fix/fresh-2 main
out="$(git -C "$FIRST" pull 2>&1)"
check "the pull succeeds" test $? -eq 0
check "removes the merged worktree and its branch" removed merged
check "removes a merged branch without a worktree" removed no-worktree
check "keeps an unmerged worktree" kept unmerged
check "keeps uncommitted work" kept dirty
check "says why" says "untracked"
check "keeps a commit made after the merge" kept extended
check "keeps a worktree a program runs in" kept busy
check "names the program" says sleep
check "keeps notes in docs/wip, which git ignores" test -f "$(path_of notes)/docs/wip/draft.md"
check "says why" says "docs/wip"
check "keeps a worktree that contains another one" kept outer
check "says that a worktree is only partly deleted" says "$(path_of stuck) is only partly deleted"
check "keeps a worktree without commits: a session may just have started" kept fresh
check "does not list unfinished work" silent_on unmerged

echo "Case: git pull on main, GitHub unreachable"
push_to_main two
out="$(GH_DOWN=1 git -C "$FIRST" pull 2>&1)"
check "the pull still succeeds" test $? -eq 0

echo "Case: run by hand"
clean
check "removes a worktree without commits" removed fresh
check "removes a branch without commits" removed fresh-2
check "keeps an unmerged worktree" kept unmerged
check "says why" says "fix/unmerged: its last commit is in no merged PR"

echo
echo "$pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
