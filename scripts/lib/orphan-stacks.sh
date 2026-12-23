# shellcheck shell=bash
# Sourced, not run.
#
# remove_orphan_stacks <checkout>
#   Removes the containers, volumes, network and images of every deleted
#   worktree of this repository (#1418). A stack is removed only if
#     - its label names this repository (docker-compose.dev.yml, `db`),
#     - its directory no longer exists, and
#     - git no longer lists that directory: a worktree on an unmounted disk
#       is still listed.
#   Fails if git or docker cannot answer, or if a stack is left behind.

remove_orphan_stacks() {
  local git_dir worktrees stacks project dir status=0
  git_dir="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)" || return 1
  worktrees="$(git -C "$1" worktree list --porcelain)" || return 1
  stacks="$(docker ps -a --filter "label=projekt-manager.git-dir=$git_dir" \
    --format '{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}')" || return 1

  while IFS=$'\t' read -r project dir; do
    [[ -n "$project" && -n "$dir" && ! -e "$dir" ]] || continue
    if grep -qxF -- "worktree $dir" <<<"$worktrees"; then
      echo "Kept stack $project: git still lists $dir. If it is gone for good: git worktree prune"
    elif _remove_stack "$project"; then
      echo "Removed stack $project: $dir was deleted"
    else
      status=1
    fi
  done <<<"$stacks"
  return "$status"
}

_remove_stack() {
  local out images
  # From / so that no checkout's .env adds its COMPOSE_FILE.
  if ! out="$(cd / && docker compose -p "$1" down -v 2>&1 </dev/null)"; then
    printf 'ERROR: stack %s is not removed:\n%s\n' "$1" "$out" >&2
    return 1
  fi
  # `down` keeps images with a tag of their own (setup-checkout.sh sets it).
  images="$(docker images --filter "reference=ghcr.io/projekt-manager-org/*:dev-$1" --format '{{.Repository}}:{{.Tag}}')" || return 1
  [[ -z "$images" ]] || xargs docker image rm <<<"$images" >/dev/null
}
