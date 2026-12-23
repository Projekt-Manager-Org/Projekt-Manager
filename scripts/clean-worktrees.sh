#!/usr/bin/env bash
#
# Removes finished branches with their worktree and Docker stack (#1418).
#
#   git pull on main -> .husky/post-merge -> clean-worktrees.sh --merged-only
#
# A branch is finished when
#   - its last commit is part of a merged PR; squash merges look unmerged to
#     `git branch -d`, so GitHub is asked, or
#   - it has no commits of its own. Not with --merged-only: it may belong to a
#     session that has just started.
#
# Never removed: `main`, a branch checked out in the first checkout, and a
# worktree that is locked, holds uncommitted work, notes in docs/wip/ or another
# worktree, or has a program running in it. Other files git ignores, such as
# .env, go with the worktree.
#
# Then removes the stacks of worktrees deleted any other way.
#
# Usage:
#   scripts/clean-worktrees.sh [--merged-only]
#
# Exits 1 if GitHub, git or docker could not answer, or if a removal failed.
# Keeping something on purpose is not a failure.
set -euo pipefail

merged_only=0
case "${1:-}" in
  '') ;;
  --merged-only) merged_only=1 ;;
  *) echo "Usage: $0 [--merged-only]" >&2; exit 2 ;;
esac

cd "$(dirname "${BASH_SOURCE[0]}")/.."
# A git hook exports GIT_DIR and others; they would redirect `git -C`.
# shellcheck disable=SC2046  # one variable name per word
unset $(git rev-parse --local-env-vars)
# shellcheck source=scripts/lib/orphan-stacks.sh
. scripts/lib/orphan-stacks.sh

# The first checkout: git lists it first. Later steps delete worktrees, maybe
# the one this script was called from.
worktrees="$(git worktree list --porcelain)"
FIRST="${worktrees%%$'\n'*}"
FIRST="${FIRST#worktree }"
cd "$FIRST"

# Programs that sit idle in a worktree: the Claude app keeps the first two for
# every open session, podman the third.
IDLE_PROGRAMS=' claude disclaimer catatonit '

# Prints a program whose working directory is inside $1; fails if none is.
program_in() {
  local cwd dir name
  while IFS=$'\t' read -r cwd dir; do
    [[ "$dir" == "$1" || "$dir" == "$1"/* ]] || continue
    name="$(cat "${cwd%/cwd}/comm" 2>/dev/null)" || continue
    [[ "$IDLE_PROGRAMS" == *" $name "* ]] || { echo "$name"; return 0; }
  done <<<"$running"
  return 1
}
# Other users' processes are unreadable, and processes end while find runs.
running="$(find /proc/[0-9]*/cwd -maxdepth 0 -printf '%p\t%l\n' 2>/dev/null || true)"
[[ -n "$running" ]] || { echo "ERROR: cannot read running programs from /proc" >&2; exit 1; }

# Prints why a worktree has to stay where git itself would delete it; fails if
# nothing speaks against it.
reason_to_keep() {
  local program
  if [[ ! -d "$1" ]]; then
    echo "$1 is missing. If it is gone for good: git worktree prune"
  elif program="$(program_in "$1")"; then
    echo "$program is running in $1"
  elif [[ -n "$(find "$1/docs/wip" -type f -print -quit 2>/dev/null)" ]]; then
    echo "there are notes in $1/docs/wip"
  elif grep -qF -- "worktree $1/" <<<"$worktrees"; then
    echo "another worktree is inside $1"
  else
    return 1
  fi
}

status=0
github_answers=1

# in_merged_pr <branch> <commit>
in_merged_pr() {
  local commits
  ((github_answers)) || return 1
  if ! commits="$(gh pr list --head "$1" --state merged --json commits --jq '.[].commits[].oid')"; then
    echo "WARNING: GitHub could not be asked; merged branches stay" >&2
    github_answers=0
    status=1
    return 1
  fi
  grep -qxF -- "$2" <<<"$commits"
}

while IFS=$'\t' read -r branch commit dir; do
  [[ "$branch" != main && "$dir" != "$FIRST" ]] || continue

  if git merge-base --is-ancestor "$commit" refs/remotes/origin/main; then
    ((!merged_only)) || continue
    why="no commits of its own"
  elif in_merged_pr "$branch" "$commit"; then
    why="merged"
  else
    ((merged_only)) || echo "Kept $branch: its last commit is in no merged PR"
    continue
  fi

  if [[ "$(git rev-parse "refs/heads/$branch")" != "$commit" ]]; then
    echo "Kept $branch: it got a new commit just now"
    continue
  fi
  if [[ -n "$dir" ]]; then
    if reason="$(reason_to_keep "$dir")"; then
      echo "Kept $branch ($why): $reason"
      continue
    fi
    # Without --force git refuses a locked worktree and uncommitted work.
    if ! refusal="$(git worktree remove "$dir" 2>&1)"; then
      if grep -qxF -- "worktree $dir" <<<"$(git worktree list --porcelain)"; then
        echo "Kept $branch ($why): $refusal"
      else
        echo "ERROR: $dir is only partly deleted, remove the rest by hand: $refusal" >&2
        status=1
      fi
      continue
    fi
  fi
  if git branch -q -D "$branch"; then
    echo "Removed $branch ($why)"
  else
    status=1
  fi
done < <(git for-each-ref refs/heads --format='%(refname:short)%09%(objectname)%09%(worktreepath)')

((merged_only)) || git worktree list | sed -n '/(detached HEAD)/s/^/Kept, on no branch: /p'

remove_orphan_stacks "$FIRST" || status=1
exit "$status"
