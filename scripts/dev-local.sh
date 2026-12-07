#!/usr/bin/env bash
# Web app against the local Docker backend (infra/compose/compose.local.yml).
# Open http://localhost:56080: local Caddy serves the API there and proxies every other
# path to this dev server (:3200, or WEB_PORT), the same single-origin layout as production.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
env_file="$root/infra/compose/local.env"
env_value() { { grep -E "^$1=" "$env_file" || true; } | tail -n 1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/'; }
anon="$(env_value ANON_KEY)"
service="$(env_value SERVICE_ROLE_KEY)"
[ -n "$anon" ] || { echo "ANON_KEY missing in $env_file" >&2; exit 1; }
[ -n "$service" ] || { echo "SERVICE_ROLE_KEY missing in $env_file" >&2; exit 1; }
# Process env beats .env, so the old hosted project in .env is never used here.
export NEXT_PUBLIC_SUPABASE_URL=http://localhost:56080
export NEXT_PUBLIC_SUPABASE_ANON_KEY="$anon"
# The demo role switcher resets demo MFA with this key; the one in .env is the hosted project's.
export SUPABASE_SERVICE_ROLE_KEY="$service"
cd "$root"
exec npx next dev -p "${WEB_PORT:-3200}" "$@"
