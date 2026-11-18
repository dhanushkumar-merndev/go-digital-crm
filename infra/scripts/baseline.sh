#!/usr/bin/env bash
# Read-only dump of the hosted database, for comparison and the data move.
# backend/db/schema.sql is the schema we load; this dump is only to check it against hosted.
#
# Migrations are not replayed for the self-hosted database, because deployed functions
# were patched in place over time. The live catalog is the source of truth.
#
# Dumped schemas:
#   public, app_private  the CRM (tables, 850+ functions, RLS policies, grants)
#   auth                 GoTrue's tables, so a later data restore lands unchanged and
#                        the Rust auth service reads the same rows
#
# Supabase's realtime schema is not dumped. backend/db/platform/ recreates the two
# functions the CRM calls (realtime.send, realtime.topic) on top of NOTIFY.
#
# Usage: infra/scripts/baseline.sh            (writes backend/db/.local/hosted-schema.sql)
#        infra/scripts/baseline.sh --data     (also writes a data-only snapshot to
#                                              backend/db/.local/, which is gitignored)
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
image="${PG_IMAGE:-public.ecr.aws/supabase/postgres:17.11.0.018}"
url="$("$root/infra/scripts/prod-db-url.sh")"
out="$root/backend/db/.local/hosted-schema.sql"
mkdir -p "$root/backend/db/.local"

run_pg_dump() {
  docker run --rm -i --network host "$image" pg_dump "$url" "$@"
}

attempt() {
  # Retries with a pause, so a busy or capped network delays the dump instead of failing it.
  local n=0
  until "$@"; do
    n=$((n + 1))
    if [ "$n" -ge 5 ]; then return 1; fi
    echo "dump failed, retrying in $((n * 20))s" >&2
    sleep $((n * 20))
  done
}

dump_schema() {
  run_pg_dump --schema-only --no-comments \
    --schema=public --schema=app_private --schema=auth \
    --exclude-table='auth.schema_migrations' >"$out.tmp"
}

attempt dump_schema
mv "$out.tmp" "$out"
echo "schema written to $out ($(wc -l <"$out") lines)"

if [ "${1:-}" = "--data" ]; then
  mkdir -p "$root/backend/db/.local"
  data="$root/backend/db/.local/data.sql"
  # pg_dump ignores --schema when --table is given, so auth rows are a second pass.
  dump_data() {
    {
      run_pg_dump --data-only --no-comments \
        --table='auth.users' --table='auth.identities' --table='auth.mfa_factors'
      run_pg_dump --data-only --no-comments \
        --schema=public --schema=app_private \
        --exclude-table-data='public.audit_logs'
    } >"$data.tmp"
  }
  attempt dump_data
  mv "$data.tmp" "$data"
  echo "data written to $data ($(du -h "$data" | cut -f1))"
fi
