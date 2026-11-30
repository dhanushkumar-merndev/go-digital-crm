#!/usr/bin/env bash
# Builds the local images (gdm/*:local) one at a time, sized so the machine stays usable.
#
#   infra/scripts/build-images.sh                    # every service in compose.local.yml
#   infra/scripts/build-images.sh crm-api voice-server
#   JOBS=20 infra/scripts/build-images.sh            # more parallel compile jobs
#
# Compile jobs default to half the cores, and at most one per 3 GB of free memory: a Rust
# release link takes 1-2 GB, and a full-speed build (one job per core) froze a 28-core,
# 62 GB desktop. Images are built in turn, not together, for the same reason.
# Production images are built by .github/workflows/images.yml, not by this script.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
compose=(docker compose -p gdm-local -f "$root/infra/compose/compose.local.yml"
  --env-file "$root/infra/compose/local.env")

cores="$(nproc)"
free_gb="$(awk '/MemAvailable/ {print int($2 / 1048576)}' /proc/meminfo)"
jobs="${JOBS:-$(( cores / 2 ))}"
by_memory=$(( free_gb / 3 ))
[ "$by_memory" -ge 1 ] || by_memory=1
[ -n "${JOBS:-}" ] || [ "$jobs" -le "$by_memory" ] || jobs="$by_memory"
[ "$jobs" -ge 1 ] || jobs=1

if [ "$#" -gt 0 ]; then
  services=("$@")
else
  mapfile -t services < <("${compose[@]}" --profile '*' config --format json \
    | jq -r '.services | to_entries[] | select(.value.build != null) | .key')
fi

echo "building ${services[*]} with $jobs compile jobs ($cores cores, ${free_gb} GB free)"
for svc in "${services[@]}"; do
  echo "== $svc"
  start=$SECONDS
  nice -n 19 "${compose[@]}" --profile '*' build --build-arg "CARGO_BUILD_JOBS=$jobs" "$svc"
  echo "   $svc built in $(( SECONDS - start )) s"
done
