# shellcheck shell=bash
# Sourced, not run. Sets LOCAL_PROJECT (compose project) and LOCAL_BUCKET of
# this checkout's dev stack. Asks compose rather than parsing `.env`: without
# COMPOSE_PROJECT_NAME the project is the checkout's directory name (#1359).
# Fails the caller if compose cannot resolve the checkout, e.g. without `.env`.
#
#   . "$REPO_ROOT/scripts/lib/local-stack.sh" "$REPO_ROOT"

_local_stack_env="$(cd "$1" && docker compose config --environment)"
# shellcheck disable=SC2034  # consumed by the sourcing script
LOCAL_PROJECT="$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' <<<"$_local_stack_env")"
# shellcheck disable=SC2034  # consumed by the sourcing script
LOCAL_BUCKET="$(sed -n 's/^STORAGE_BUCKET=//p' <<<"$_local_stack_env")"
unset _local_stack_env
