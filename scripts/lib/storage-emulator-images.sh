# shellcheck shell=bash
# Sourced, not run. Sets STORAGE_EMULATOR_IMAGE (server) and
# STORAGE_EMULATOR_MC_IMAGE (client) from the compose overlay that pins
# them, so every launcher runs the images Renovate tracks there (ADR-0022
# § Amendments). Fails the caller if the overlay no longer has a
# digest-pinned image for either service.
#
#   . "$REPO_ROOT/scripts/lib/storage-emulator-images.sh" "$REPO_ROOT"

_storage_emulator_pin() {
  # $1 = overlay, $2 = compose service. Prints the service's `image:` value.
  local found
  found="$(awk -v svc="$2" '
    $0 == "  " svc ":" { inside = 1; next }
    /^  [^ ]/          { inside = 0 }
    inside && $1 == "image:" { print $2; exit }
  ' "$1")"
  case "$found" in
    *@sha256:*) printf '%s\n' "$found" ;;
    *)
      echo "ERROR: no digest-pinned image for service '$2' in $1." >&2
      return 1
      ;;
  esac
}

_storage_emulator_overlay="$1/docker-compose.storage-emulator.yml"
# shellcheck disable=SC2034  # consumed by the sourcing script
STORAGE_EMULATOR_IMAGE="$(_storage_emulator_pin "$_storage_emulator_overlay" storage)"
# shellcheck disable=SC2034  # consumed by the sourcing script
STORAGE_EMULATOR_MC_IMAGE="$(_storage_emulator_pin "$_storage_emulator_overlay" storage-init)"
unset _storage_emulator_overlay
