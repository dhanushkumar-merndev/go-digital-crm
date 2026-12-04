#!/usr/bin/env bash
# Loads an empty local or server database:
#   1. platform/00_roles.sql, 01_service_logins.sql   roles, extensions, service logins
#   2. backend/db/schema.sql                            the CRM schema (one file)
#   3. platform/9*.sql                                  realtime, jobs, voice (ours)
#   4. backend/db/migrations/*.sql                      changes made after schema.sql
#   5. backend/db/reference.sql                         platform reference rows (modules,
#      permissions, plan, Super Admin role, timezones); insert-if-absent
#   6. with --data: backend/db/.local/data.sql          snapshot from baseline.sh --data
#
# Later changes go through infra/scripts/db-migrate.sh, which this script primes.
#
# Usage: infra/scripts/db-load.sh [--data] [--env infra/compose/local.env]
#        DB_CONTAINER overrides the target container (default gdm-local-db-1).
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
env_file="$root/infra/compose/local.env"
with_data=0
while [ $# -gt 0 ]; do
  case "$1" in
    --data) with_data=1 ;;
    --env) env_file="$2"; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
# Read only the passwords this script needs, as plain text. Sourcing the file would run any
# $, ` or < inside a value as shell code.
# A missing optional key (METRICS_DB_PASSWORD) reads as empty instead of stopping the script.
env_value() { { grep -E "^$1=" "$env_file" || true; } | tail -n 1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/'; }
CRM_API_DB_PASSWORD="$(env_value CRM_API_DB_PASSWORD)"
CRM_WORKER_DB_PASSWORD="$(env_value CRM_WORKER_DB_PASSWORD)"
CRM_WHATSAPP_DB_PASSWORD="$(env_value CRM_WHATSAPP_DB_PASSWORD)"
VOICE_DB_PASSWORD="$(env_value VOICE_DB_PASSWORD)"
METRICS_DB_PASSWORD="$(env_value METRICS_DB_PASSWORD)"
container="${DB_CONTAINER:-gdm-local-db-1}"

psql_run() {
  docker exec -i "$container" psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"
}

if [ "$(psql_run -At -c "select count(*) from pg_namespace where nspname = 'app_private'")" != "0" ]; then
  echo "database already has the CRM schema; drop the volume to reload" >&2
  exit 1
fi

echo "roles and extensions"
psql_run <"$root/backend/db/platform/00_roles.sql"
psql_run -v crm_api_password="$CRM_API_DB_PASSWORD" \
  -v crm_worker_password="$CRM_WORKER_DB_PASSWORD" \
  -v crm_whatsapp_password="$CRM_WHATSAPP_DB_PASSWORD" \
  -v voice_password="$VOICE_DB_PASSWORD" \
  ${METRICS_DB_PASSWORD:+-v metrics_password="$METRICS_DB_PASSWORD"} \
  <"$root/backend/db/platform/01_service_logins.sql"

echo "schema"
# The empty database already has schema public (recreated in 00_roles.sql with pg_trgm).
sed -e '/^CREATE SCHEMA public;$/d' -e '/^ALTER SCHEMA public OWNER TO/d' \
  "$root/backend/db/schema.sql" | psql_run

for file in "$root"/backend/db/platform/9*.sql; do
  echo "platform $(basename "$file")"
  psql_run <"$file"
done

# Platform files are recorded as applied; later changes in backend/db/migrations are run.
DB_CONTAINER="$container" "$root/infra/scripts/db-migrate.sh" --root "$root" --mark-applied --platform-only
DB_CONTAINER="$container" "$root/infra/scripts/db-migrate.sh" --root "$root"

# Without these rows nobody can sign in: no permissions, no plan, no Super Admin role.
echo "reference data"
psql_run <"$root/backend/db/reference.sql"

if [ "$with_data" = 1 ]; then
  data="$root/backend/db/.local/data.sql"
  [ -f "$data" ] || { echo "no snapshot at $data; run baseline.sh --data" >&2; exit 1; }
  echo "data snapshot ($(du -h "$data" | cut -f1))"
  # replica mode skips triggers and FK checks while the snapshot loads in dump order.
  { echo "set session_replication_role = replica;"; cat "$data"; } | psql_run
  psql_run -c "analyze"
fi
echo "done"
