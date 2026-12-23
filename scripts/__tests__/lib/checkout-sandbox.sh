# shellcheck shell=bash
# Sourced, not run. Sandbox checkouts for tests of the checkout scripts
# (#1377, #1418).
#
# sandbox_env <tmp-root>
#   Unsets what would override a sandbox's .env, moves $HOME (the dev age key
#   lands there) and puts <tmp-root>/bin, with a stub `age-keygen`, on $PATH.
# make_checkout <dir>
#   A git repository on branch main holding this checkout's working files.

PORT_VARS=(PORT VITE_DEV_PORT DB_HOST_PORT STORAGE_HOST_PORT STORAGE_CONSOLE_HOST_PORT E2E_API_PORT E2E_VITE_PORT)

sandbox_env() {
  unset "${PORT_VARS[@]}" COMPOSE_FILE COMPOSE_PROJECT_NAME APP_IMAGE_TAG DATABASE_URL STORAGE_ENDPOINT
  unset VITE_API_PROXY_TARGET BINARY_AGE_IDENTITY_PATH ENV_FILE CHECKOUT_GIT_DIR
  export HOME="$1/home"
  mkdir -p "$HOME" "$1/bin"
  cat >"$1/bin/age-keygen" <<'STUB'
#!/usr/bin/env bash
[[ "$1" == -y ]] && { echo age1pq1stub; exit 0; }
echo AGE-SECRET-KEY-STUB >"${!#}"
STUB
  chmod +x "$1/bin/age-keygen"
  export PATH="$1/bin:$PATH"
}

make_checkout() {
  local source
  source="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
  mkdir -p "$1/docker" "$1/.husky"
  cp -r "$source"/{scripts,src,.env.example,vite.config.ts,package.json} "$source"/docker-compose*.yml "$1/"
  cp -r "$source/docker/." "$1/docker/"
  find "$source/.husky" -maxdepth 1 -type f -exec cp {} "$1/.husky/" \;
  printf '.env\nnode_modules\n.claude/\ndocs/wip/\n' >"$1/.gitignore"
  git -C "$1" init -q -b main
  git -C "$1" config user.name t
  git -C "$1" config user.email t@example.invalid
  git -C "$1" config commit.gpgsign false
  git -C "$1" config core.hooksPath /dev/null
  git -C "$1" add -A
  git -C "$1" commit -qm init
}
