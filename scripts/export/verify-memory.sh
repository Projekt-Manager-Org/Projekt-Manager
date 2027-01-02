#!/usr/bin/env bash
# One full export in the real app image, within the memory and CPU limits of
# docker-compose.yml, over a database of 50,000 photos (#1548), then 100 videos
# mixed with 100 photos, both at their size cap (#1531, #1653). The export shares
# that memory with the web server, so a test of the export alone does not show
# whether it fits.
#
# Runs nightly (.github/workflows/e2e.yml), not on a PR: an export of this size
# takes minutes. Owns its Postgres, storage emulator and network, and publishes
# no port, so it can run beside a dev stack.
#
# USAGE
#   docker compose build app && npm run test:export-memory
#   PHOTOS=100000 PHOTO_BYTES=70000 npm run test:export-memory
#
# Above 65,535 files the archive must pass 4 GB, as real photos make it:
# client-zip 2.6.0 writes a broken zip for that many files below 4 GB.
#
# Needs a built app image (APP_IMAGE); it builds nothing.

set -euo pipefail

: "${APP_IMAGE:?APP_IMAGE is required (a prebuilt app image tag)}"
PHOTOS="${PHOTOS:-50000}"
PHOTO_BYTES="${PHOTO_BYTES:-2000}"
VIDEOS="${VIDEOS:-100}"
TIMEOUT_SECONDS="${TIMEOUT_SECONDS:-1500}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

if ! docker image inspect "$APP_IMAGE" >/dev/null 2>&1; then
  echo "ERROR: image '$APP_IMAGE' is not in the local store. Build it: docker compose build app" >&2
  exit 1
fi

# Read from the files that pin them, so that they cannot drift.
size_cap() {
  local bytes
  bytes="$(($(sed -nE "s/^  $1: ([0-9 *]+),\$/\1/p" src/config/attachmentConfig.ts)))"
  [ "$bytes" -gt 0 ] || { echo "ERROR: no $1 in src/config/attachmentConfig.ts" >&2; return 1; }
  printf '%s\n' "$bytes"
}
VIDEO_BYTES="$(size_cap videoCapBytes)"
LARGE_PHOTO_BYTES="$(size_cap perFileCapBytes)"
PG_IMAGE="$(grep -oE 'postgres:[0-9]+(\.[0-9]+)*-alpine@sha256:[0-9a-f]{64}' docker/db/Dockerfile | head -1)"
# shellcheck source=scripts/lib/storage-emulator-images.sh
. scripts/lib/storage-emulator-images.sh "$REPO_ROOT"
app_limit() {
  local value
  value="$(awk -v key="$1:" '/^  [a-z]/ { in_app = ($1 == "app:") } in_app && $1 == key { print $2; exit }' docker-compose.yml)"
  : "${value:?no $1 on the app service in docker-compose.yml}"
  printf '%s\n' "$value"
}
MEM_LIMIT="$(app_limit mem_limit)"
CPUS="$(app_limit cpus)"

# Throwaway values: nothing here is reachable from outside the network.
export MINIO_ROOT_USER=export-root MINIO_ROOT_PASSWORD=export-root-secret
export STORAGE_ACCESS_KEY=export-app STORAGE_SECRET_KEY=export-app-secret
export STORAGE_BUCKET=pm-export
export ADMIN_USERNAME=export-admin ADMIN_PASSWORD=export-memory-passphrase
PG_PASSWORD=export-pg

NETWORK="pm-export-net-$$"
DB="pm-export-db-$$"
STORAGE="pm-export-storage-$$"
DOUBLE="pm-export-double-$$"
APP="pm-export-app-$$"
STAGING="pm-export-staging-$$"
OUT="$(mktemp -d)"
# The client runs as the image's user.
chmod 0777 "$OUT"

cleanup() {
  local code=$?
  if [ "$code" -ne 0 ]; then
    echo "--- app ---" >&2
    docker inspect "$APP" --format 'exit code {{.State.ExitCode}}, killed for memory: {{.State.OOMKilled}}' >&2 || true
    docker logs --tail 25 "$APP" 2>&1 | cut -c1-300 >&2 || true
  fi
  docker rm -f -v "$APP" "$DOUBLE" "$STORAGE" "$DB" >/dev/null 2>&1 || true
  docker volume rm "$STAGING" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  rm -rf "$OUT"
  return "$code"
}
trap cleanup EXIT

retry() {
  local tries=$1 out
  shift
  until out="$("$@" 2>&1)"; do
    tries=$((tries - 1))
    if [ "$tries" -le 0 ]; then
      echo "ERROR: '$1 $2' kept failing: $out" >&2
      return 1
    fi
    sleep 1
  done
}

echo "=== Database and storage"
docker network create "$NETWORK" >/dev/null
SUBNET="$(docker network inspect "$NETWORK" --format '{{(index .IPAM.Config 0).Subnet}}')"
docker run -d --name "$DB" --network "$NETWORK" \
  -e POSTGRES_USER=pm -e POSTGRES_PASSWORD="$PG_PASSWORD" -e POSTGRES_DB=projekt_manager \
  -e POSTGRES_INITDB_ARGS=--data-checksums "$PG_IMAGE" >/dev/null
docker run -d --name "$STORAGE" --network "$NETWORK" --network-alias storage \
  -e MINIO_ROOT_USER -e MINIO_ROOT_PASSWORD \
  "$STORAGE_EMULATOR_IMAGE" server /data --console-address ":9001" >/dev/null
docker run --rm --network "$NETWORK" -v "${REPO_ROOT}/docker/init-storage.sh:/init-storage.sh:ro" \
  -e MINIO_ROOT_USER -e MINIO_ROOT_PASSWORD -e STORAGE_ACCESS_KEY -e STORAGE_SECRET_KEY -e STORAGE_BUCKET \
  --entrypoint /bin/sh "$STORAGE_EMULATOR_MC_IMAGE" /init-storage.sh >/dev/null

IDENTITY="$(docker run --rm --entrypoint age-keygen "$APP_IMAGE" -pq 2>/dev/null)"
BINARY_AGE_RECIPIENT="$(printf '%s\n' "$IDENTITY" | docker run --rm -i --entrypoint age-keygen "$APP_IMAGE" -y)"
export BINARY_AGE_RECIPIENT

docker run -d --name "$DOUBLE" --network "$NETWORK" -e BINARY_AGE_RECIPIENT -e PHOTO_BYTES="$PHOTO_BYTES" \
  -e LARGE_PHOTO_BYTES="$LARGE_PHOTO_BYTES" -e VIDEO_BYTES="$VIDEO_BYTES" \
  -v "${REPO_ROOT}/scripts/export/storage-double.mjs:/double.mjs:ro" "$APP_IMAGE" node /double.mjs >/dev/null
wrapped_key() { docker logs "$DOUBLE" 2>/dev/null | grep -m1 -E '^[A-Za-z0-9+/=]+$'; }
retry 30 wrapped_key key
WRAPPED_KEY="$(wrapped_key)"

echo "=== App: $APP_IMAGE with $MEM_LIMIT of memory, $CPUS CPU"
# As the `app` service in docker-compose.yml. Without swap, and without a
# restart, so that a run past the limit fails instead of being slow.
retry 60 docker exec "$DB" pg_isready -h 127.0.0.1 -U pm -d projekt_manager
docker volume create "$STAGING" >/dev/null
docker run -d --init --name "$APP" --network "$NETWORK" \
  --memory "$MEM_LIMIT" --memory-swap "$MEM_LIMIT" --cpus "$CPUS" \
  --read-only --tmpfs /tmp --tmpfs /run/binary-key:mode=0700,uid=1001,gid=1001 \
  -v "${STAGING}:/var/lib/projekt-manager/takeout" \
  -e TAKEOUT_STAGING_DIR=/var/lib/projekt-manager/takeout \
  -e DATABASE_URL="postgresql://pm:${PG_PASSWORD}@${DB}:5432/projekt_manager" \
  -e NODE_ENV=production -e LISTEN_HOST=0.0.0.0 -e PORT=3000 -e TRUSTED_PROXY_CIDRS="$SUBNET" \
  -e STORAGE_ENDPOINT="http://${DOUBLE}:9000" -e STORAGE_PUBLIC_ENDPOINT=http://localhost:9000 \
  -e STORAGE_REGION=us-east-1 -e STORAGE_BUCKET -e STORAGE_ACCESS_KEY -e STORAGE_SECRET_KEY \
  -e BACKUP_STORAGE_ENDPOINT="http://${DOUBLE}:9000" -e BACKUP_STORAGE_REGION=us-east-1 \
  -e BACKUP_STORAGE_BUCKET="$STORAGE_BUCKET" \
  -e BACKUP_STORAGE_ACCESS_KEY="$STORAGE_ACCESS_KEY" -e BACKUP_STORAGE_SECRET_KEY="$STORAGE_SECRET_KEY" \
  -e BACKUP_AGE_RECIPIENT="$BINARY_AGE_RECIPIENT" \
  -e BINARY_AGE_RECIPIENT -e BINARY_AGE_IDENTITY_PATH=/run/binary-key/identity \
  -e BOOTSTRAP_ADMIN_USERNAME="$ADMIN_USERNAME" -e BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  -e BOOTSTRAP_ADMIN_DISPLAY_NAME=Export \
  "$APP_IMAGE" >/dev/null
load_identity() { printf '%s' "$IDENTITY" | docker exec -i "$APP" load-binary-key; }
retry 30 load_identity identity
bash scripts/smoke-app-health.sh "$APP" 90

echo "=== $PHOTOS photos, $VIDEOS videos of $((VIDEO_BYTES / 1024 / 1024)) MB with as many large photos"
# 60 per project, 2 projects per customer. `wrapped_thumb_dek` is not used by
# an export, but reading it was part of the defect. An export takes the files by
# creation time, then by id: one statement mixes its videos and photos.
docker exec -i "$DB" psql -h 127.0.0.1 -U pm -d projekt_manager -v ON_ERROR_STOP=1 --quiet \
  -v photos="$PHOTOS" -v bytes="$PHOTO_BYTES" -v videos="$VIDEOS" -v video_bytes="$VIDEO_BYTES" \
  -v large_photo_bytes="$LARGE_PHOTO_BYTES" -v key="$WRAPPED_KEY" <<'SQL'
CREATE TEMP TABLE seeded AS
  SELECT n, gen_random_uuid() AS project_id, gen_random_uuid() AS customer_id
  FROM generate_series(0, :photos / 60) n;
INSERT INTO customers (id, name, phone, email, notes)
  SELECT customer_id, 'Kunde ' || n, '0221 ' || n, 'kunde' || n || '@example.invalid', repeat('Notiz ', 20)
  FROM seeded WHERE n % 2 = 0;
INSERT INTO projects (id, number, title, status, status_changed_at, customer_id, notes)
  SELECT p.project_id, '2026-' || p.n, 'Fassade und Treppenhaus ' || p.n, 'in_arbeit', now(), c.customer_id,
    repeat('Notiz ', 20)
  FROM seeded p JOIN seeded c ON c.n = p.n - p.n % 2;
INSERT INTO attachments (project_id, status, kind, label, filename, mime_type, size_bytes,
    ciphertext_size_bytes, original_key, wrapped_dek, wrapped_thumb_dek, wrapped_dek_version)
  SELECT s.project_id, 'ready', 'photo', 'foto', 'IMG_20260714_' || i || '.jpg', 'image/jpeg', :bytes,
    :bytes, 'attachments/bulk/' || i, :'key', :'key', 2
  FROM generate_series(1, :photos) i JOIN seeded s ON s.n = i / 60;
INSERT INTO attachments (project_id, status, kind, label, filename, mime_type, size_bytes,
    ciphertext_size_bytes, original_key, wrapped_dek, wrapped_thumb_dek, wrapped_dek_version)
  SELECT s.project_id, 'ready', f.kind, f.label, f.kind || '_' || i || f.extension, f.mime_type, f.bytes,
    f.bytes, 'attachments/bulk/' || f.kind || '/' || i, :'key', :'key', 2
  FROM generate_series(1, :videos) i JOIN seeded s ON s.n = i % (:photos / 60 + 1)
  CROSS JOIN (VALUES ('video', 'sonstiges', '.mp4', 'video/mp4', :video_bytes),
    ('photo', 'foto', '.jpg', 'image/jpeg', :large_photo_bytes)) f (kind, label, extension, mime_type, bytes);
SQL

echo "=== Export"
started=$SECONDS
docker run --rm --network "$NETWORK" -v "${OUT}:/out" \
  -e APP_URL="http://${APP}:3000" -e ADMIN_USERNAME -e ADMIN_PASSWORD -e FILES="$((PHOTOS + 2 * VIDEOS))" \
  -e TIMEOUT_SECONDS="$TIMEOUT_SECONDS" \
  -v "${REPO_ROOT}/scripts/export/run-export.mjs:/run-export.mjs:ro" "$APP_IMAGE" node /run-export.mjs
# shellcheck disable=SC2016 # expands in the container
peak="$(docker exec "$APP" sh -c 'cat /proc/$(pgrep -o node)/status' | awk '/^VmHWM/ { print int($2 / 1024) }')"
unzip -tqq "${OUT}/export.zip"
echo "PASS: $((PHOTOS + 2 * VIDEOS)) files, ${VIDEOS} of them videos, in $((SECONDS - started))s; the app's memory peaked at ${peak} MB"
