#!/usr/bin/env bash
# Prints a read-only-use connection string for the hosted database through the IPv4
# session pooler. The direct host is IPv6-only from most networks. The project ref and
# pooler host are in backend/db/.local/hosted/ (gitignored, copied from `supabase link`).
# Password comes from DB_URL in .env; it is never echoed by the callers.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
db_url="$(grep -E '^DB_URL=' "$root/.env" | head -1 | cut -d= -f2- | tr -d '"'"'")"
[ -n "$db_url" ] || { echo "DB_URL missing in .env" >&2; exit 1; }
password="$(node -e 'console.log(decodeURIComponent(new URL(process.argv[1]).password))' "$db_url")"
ref="$(cat "$root/backend/db/.local/hosted/project-ref")"
pooler="$(cat "$root/backend/db/.local/hosted/pooler-url")"
host="$(node -e 'console.log(new URL(process.argv[1]).host)' "$pooler")"
encoded="$(node -e 'console.log(encodeURIComponent(process.argv[1]))' "$password")"
echo "postgresql://postgres.${ref}:${encoded}@${host}/postgres?sslmode=require"
