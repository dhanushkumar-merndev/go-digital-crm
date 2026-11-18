#!/usr/bin/env bash
# Applies database changes made after backend/db/schema.sql, once each, and records them in
# app_private.schema_versions:
#   backend/db/platform/9*.sql      our platform files (realtime, jobs, cache, voice, ...)
#   backend/db/migrations/*.sql     later changes, in name order
# Each file runs in its own transaction. A recorded file whose contents later change is
# reported, never re-run: write a new file for the change instead.
#
# Usage: infra/scripts/db-migrate.sh [--root DIR] [--mark-applied] [--dry-run]
#   --root          folder holding backend/db (default: the repo; on a server, deploy.sh
#                   copies it to /opt/gdm/db)
#   --mark-applied  record files as applied without running them (a database that
#                   db-load.sh already built)
#   --platform-only only the platform files (db-load.sh marks those, then runs migrations)
#   DB_CONTAINER    target container (default gdm-local-db-1; on servers gdm-db-1)
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
mark=0
dry=0
platform_only=0
while [ $# -gt 0 ]; do
  case "$1" in
    --root) root="$2"; shift ;;
    --mark-applied) mark=1 ;;
    --dry-run) dry=1 ;;
    --platform-only) platform_only=1 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
container="${DB_CONTAINER:-gdm-local-db-1}"

psql_run() {
  docker exec -i "$container" psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"
}

psql_run <<'SQL'
set client_min_messages = warning;
create table if not exists app_private.schema_versions (
  name text primary key,
  checksum text not null,
  applied_at timestamptz not null default now()
);
revoke all on app_private.schema_versions from public;
SQL

files=()
for file in "$root"/backend/db/platform/9*.sql; do
  files+=("backend/db/platform/$(basename "$file")")
done
if [ "$platform_only" = 0 ]; then
  for file in "$root"/backend/db/migrations/*.sql; do
    [ -e "$file" ] || continue
    files+=("backend/db/migrations/$(basename "$file")")
  done
fi

applied=0
skipped=0
changed=0
for rel in "${files[@]}"; do
  path="$root/$rel"
  [ -f "$path" ] || { echo "missing $rel" >&2; exit 1; }
  name="$(basename "$rel")"
  sum="$(sha256sum "$path" | cut -d' ' -f1)"
  recorded="$(psql_run -At -v name="$name" <<<"select checksum from app_private.schema_versions where name = :'name'")"
  if [ -n "$recorded" ]; then
    if [ "$recorded" != "$sum" ]; then
      echo "changed since applied (not re-run): $name" >&2
      changed=$((changed + 1))
    fi
    skipped=$((skipped + 1))
    continue
  fi
  if [ "$dry" = 1 ]; then
    echo "would apply $name"
    continue
  fi
  if [ "$mark" = 1 ]; then
    echo "mark $name"
  else
    echo "apply $name"
    # One transaction per file: a failure leaves nothing half-applied and nothing recorded.
    { echo "begin;"; cat "$path"; echo; echo "commit;"; } | psql_run
  fi
  psql_run -v name="$name" -v sum="$sum" \
    <<<"insert into app_private.schema_versions (name, checksum) values (:'name', :'sum')"
  applied=$((applied + 1))
done
echo "schema versions: $applied new, $skipped already applied, $changed changed"
