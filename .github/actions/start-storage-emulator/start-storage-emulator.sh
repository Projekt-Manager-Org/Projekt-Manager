#!/usr/bin/env bash
# Starts the pinned storage emulator container and provisions it with
# docker/init-storage.sh. Invoked by the sibling composite action
# (action.yml), which supplies every variable read below.
#
# Lives in a real .sh file, not an inline `run:` block, so CI's shellcheck
# gate covers it: actionlint does not read composite action.yml files
# (forcing one in parses it as a workflow and reports `"jobs" section is
# missing`), and the gate's `find` only walks real scripts.
#
# Required env — all set by action.yml:
#   MINIO_ROOT_USER / MINIO_ROOT_PASSWORD   emulator process + admin ops
#   STORAGE_ACCESS_KEY / _SECRET_KEY         capability-restricted app user
#   STORAGE_BUCKET                          always provisioned
#   STORAGE_BUCKET_TEST / _E2E              may be empty — init-storage.sh skips
set -euo pipefail

NETWORK="pm-storage-net"
CONTAINER="storage"
# The emulator answers in ~2s on a healthy runner. The 2026-07-27 flake
# (run 30244304682) showed ~62s of unbroken unavailability, so a wider
# budget alone would NOT have rescued it — the retry below is what covers
# that case. 60s only keeps a merely-slow runner out of the retry path.
READY_TIMEOUT=60
# One retry. A container that died on boot or a runner whose Docker
# networking hiccuped gets a second chance; a systematic failure still
# fails the job. Every retry emits a ::warning:: so flakes stay visible
# instead of being silently papered over.
START_ATTEMPTS=2

INIT_SCRIPT="${GITHUB_WORKSPACE}/docker/init-storage.sh"
if [ ! -f "$INIT_SCRIPT" ]; then
  echo "::error::${INIT_SCRIPT} not found — check out the repository before this action"
  exit 1
fi

# The images the dev compose stack runs (ADR-0009 — version pinning across
# environments).
# shellcheck source=scripts/lib/storage-emulator-images.sh
. "${GITHUB_WORKSPACE}/scripts/lib/storage-emulator-images.sh" "$GITHUB_WORKSPACE"

# Everything needed to tell "the emulator crashed" from "the runner's Docker
# networking is broken" apart after the fact. The 2026-07-27 flake
# (run 30244304682) was undiagnosable precisely because none of this
# was captured.
#
# Tolerant of a missing container: `docker run` may have failed before one
# existed, and `docker ps -a` is still the useful signal in that case.
dump_diagnostics() {
  echo "::group::Storage emulator diagnostics"
  echo "--- docker ps -a ---"
  docker ps -a || true
  echo "--- docker inspect ${CONTAINER} (.State) ---"
  docker inspect -f '{{json .State}}' "$CONTAINER" || true
  echo "--- docker logs ${CONTAINER} (last 200 lines) ---"
  docker logs --tail 200 "$CONTAINER" 2>&1 || true
  echo "--- health probe (verbose) ---"
  curl -sv --max-time 5 http://localhost:9000/minio/health/live 2>&1 | tail -20 || true
  echo "::endgroup::"
}

# Idempotent — a second invocation in the same job must not fail on an
# already-created network.
docker network inspect "$NETWORK" >/dev/null 2>&1 || docker network create "$NETWORK"

start_emulator() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  # Loopback for the same reason as the compose bind (docker-compose.storage-emulator.yml
  # `storage.ports`). This runner path is where the STORAGE_ACCESS_KEY values
  # hardcoded in the public workflows are actually in use, so it needs the bind
  # at least as much as the dev box does. Every consumer here is either the
  # runner itself over localhost or a container on "$NETWORK".
  #
  # `--console-address` pinned, unpublished — see docker-compose.storage-emulator.yml
  # `storage.command`.
  docker run -d --name "$CONTAINER" \
    --network "$NETWORK" \
    -p 127.0.0.1:9000:9000 \
    -e MINIO_ROOT_USER \
    -e MINIO_ROOT_PASSWORD \
    "$STORAGE_EMULATOR_IMAGE" \
    server /data --console-address ":9001"
}

# Poll the health endpoint, but bail out the moment the container is known
# to have stopped — a crashed emulator never answers, and burning the full
# timeout only delays the real error.
wait_ready() {
  local started=$SECONDS state inspect_warned=0
  while [ $((SECONDS - started)) -lt "$READY_TIMEOUT" ]; do
    if curl -sf --max-time 5 http://localhost:9000/minio/health/live >/dev/null; then
      echo "Storage emulator ready after $((SECONDS - started))s"
      return 0
    fi
    if state="$(docker inspect -f '{{.State.Status}}' "$CONTAINER" 2>/dev/null)"; then
      if [ "$state" != "running" ]; then
        echo "Storage emulator container is '${state}', not running"
        return 1
      fi
    elif [ "$inspect_warned" -eq 0 ]; then
      # `docker inspect` fails both when the container is gone and when the
      # daemon itself is unreachable — the latter being the condition this
      # step exists to diagnose. Not fatal: keep polling to READY_TIMEOUT so
      # a transient daemon hiccup gets a chance to settle rather than
      # aborting the wait 59s early.
      echo "docker inspect ${CONTAINER} failed — container gone or daemon unreachable; still polling"
      inspect_warned=1
    fi
    sleep 1
  done
  echo "Storage emulator did not answer /minio/health/live within ${READY_TIMEOUT}s"
  return 1
}

ready=false
for attempt in $(seq 1 "$START_ATTEMPTS"); do
  # `docker run` failing — a transient image pull failure is the common
  # case — belongs inside the retry envelope too,
  # not escaping via errexit with a bare docker error and no diagnostics.
  # `&&` short-circuits, and an `if` condition is exempt from `set -e`.
  if start_emulator && wait_ready; then
    ready=true
    break
  fi
  dump_diagnostics
  if [ "$attempt" -lt "$START_ATTEMPTS" ]; then
    echo "::warning::Storage emulator not ready on attempt ${attempt}/${START_ATTEMPTS} — retrying"
  fi
done

if [ "$ready" != true ]; then
  echo "::error::Storage emulator failed to start after ${START_ATTEMPTS} attempts — see the diagnostics above"
  exit 1
fi

# Mounted read-only; the script is idempotent. Network-attached so its
# `mc alias set emulator http://storage:9000` resolves.
if ! docker run --rm --network "$NETWORK" \
  -v "${INIT_SCRIPT}:/init-storage.sh:ro" \
  -e MINIO_ROOT_USER \
  -e MINIO_ROOT_PASSWORD \
  -e STORAGE_ACCESS_KEY \
  -e STORAGE_SECRET_KEY \
  -e STORAGE_BUCKET \
  -e STORAGE_BUCKET_TEST \
  -e STORAGE_BUCKET_E2E \
  --entrypoint /bin/sh \
  "$STORAGE_EMULATOR_MC_IMAGE" \
  /init-storage.sh; then
  echo "::error::Bucket provisioning (docker/init-storage.sh) failed"
  dump_diagnostics
  exit 1
fi
