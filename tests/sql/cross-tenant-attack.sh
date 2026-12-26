#!/usr/bin/env bash
# Runs cross-tenant-attack.sql as several demo users, four at a time. Local database only.
set -euo pipefail
cd "$(dirname "$0")"
db="${E2E_DB_CONTAINER:-gdm-local-db-1}"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
users=("$@")
[ ${#users[@]} -gt 0 ] || users=(anon business-owner client-admin system-administrator sales-consultant team-manager finance-executive digital-marketing-manager)
for i in "${!users[@]}"; do
  who="${users[$i]}"
  [ "$who" = anon ] || who="$who@demo.go-digital.invalid"
  docker exec -i "$db" psql -X -q -A -t -U postgres -d postgres -v who="$who" < cross-tenant-attack.sql > "$out/${users[$i]}.csv" 2>&1 &
  [ $(((i + 1) % 4)) -eq 0 ] && wait
done
wait
failed=0
for user in "${users[@]}"; do
  calls="$(sed -n 's/.*,calls,functions called,//p' "$out/$user.csv")"
  bad="$(grep -E ',(READ|LEAK),' "$out/$user.csv" || true)"
  if [ -z "$calls" ] || [ -n "$bad" ]; then
    failed=1
    echo "FAIL $user: ${bad:-did not finish: $(tail -1 "$out/$user.csv")}"
  else
    echo "ok   $user: $calls functions tried, nothing of another dealership seen"
  fi
done
exit $failed
