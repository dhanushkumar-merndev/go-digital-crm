#!/usr/bin/env bash
# Rebuilds the main server's database from the WAL-G backups. Run on the main server as the
# deploy user (deploy.sh installs it as /opt/gdm/bin/restore.sh).
#
#   restore.sh --yes-replace-database                       newest state the archive holds
#   restore.sh --yes-replace-database --target-time '2026-11-16 09:30:00+05:30'
#                                                           back to a moment (a wrong delete)
#   restore.sh --yes-replace-database --backup base_000000010000000A00000042
#
# What it does: stops the app services, keeps the current database volume under a new name
# (never deletes it), fetches the backup into a fresh volume, replays WAL to the target,
# opens the database, then starts everything again. Users sign in as before: passwords,
# connector secrets and files (Tigris) are untouched.
#
# On a brand-new server (the old one is gone): run deploy.sh once without --init-db so the
# files and settings arrive, then this script, then deploy.sh again.
set -euo pipefail
gdm="${GDM_DIR:-/opt/gdm}"
cd "$gdm"
confirm=0
target_time=""
backup="LATEST"
while [ $# -gt 0 ]; do
  case "$1" in
    --yes-replace-database) confirm=1 ;;
    --target-time) target_time="$2"; shift ;;
    --backup) backup="$2"; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
[ "$confirm" = 1 ] || {
  echo "This replaces the live database with a restored copy (the current one is kept aside)." >&2
  echo "Re-run with --yes-replace-database to go ahead." >&2
  exit 2
}
[[ "$backup" =~ ^(LATEST|base_[0-9A-F_]+)$ ]] || { echo "--backup must be LATEST or base_..." >&2; exit 2; }
if [ -n "$target_time" ]; then
  date -d "$target_time" >/dev/null 2>&1 || { echo "--target-time is not a date: $target_time" >&2; exit 2; }
fi

dc() { docker compose -f compose.prod.yml --env-file prod.env --env-file node.env "$@"; }
value() { { grep -E "^$1=" prod.env || true; } | tail -n 1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/'; }
[ -n "$(value WALG_S3_PREFIX)" ] || { echo "WALG_S3_PREFIX is empty in prod.env" >&2; exit 1; }

project="$(dc config --format json | jq -r '.name')"
volume="${project}_db-data"
image="$(dc config --format json | jq -r '.services.db.image')"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"

echo "stop services that write to the database"
dc stop crm-api crm-worker crm-whatsapp voice-server postgres-exporter 2>/dev/null || true
dc stop db 2>/dev/null || true
dc rm -f db >/dev/null 2>&1 || true

if docker volume inspect "$volume" >/dev/null 2>&1; then
  # Docker cannot rename a volume, so copy it aside; the copy is the way back.
  aside="${volume}-before-restore-$stamp"
  echo "keep the current database as volume $aside"
  docker volume create "$aside" >/dev/null
  docker run --rm -v "$volume:/from:ro" -v "$aside:/to" --entrypoint bash "$image" -c 'cp -a /from/. /to/'
  docker volume rm "$volume" >/dev/null
fi
docker volume create "$volume" >/dev/null

envs="$(mktemp)"
chmod 600 "$envs"
trap 'rm -f "$envs"' EXIT
{
  echo "WALG_S3_PREFIX=$(value WALG_S3_PREFIX)"
  echo "AWS_ACCESS_KEY_ID=$(value BACKUP_ACCESS_KEY_ID)"
  echo "AWS_SECRET_ACCESS_KEY=$(value BACKUP_SECRET_ACCESS_KEY)"
  echo "AWS_ENDPOINT=$(value BACKUP_ENDPOINT)"
  echo "AWS_REGION=$(value BACKUP_REGION)"
  echo "AWS_S3_FORCE_PATH_STYLE=true"
  echo "WALG_COMPRESSION_METHOD=zstd"
  echo "WALG_LIBSODIUM_KEY=$(value BACKUP_ENCRYPTION_KEY)"
  echo "WALG_LIBSODIUM_KEY_TRANSFORM=base64"
  echo "TARGET_TIME=$target_time"
  echo "BACKUP_NAME=$backup"
} >"$envs"

echo "fetch backup $backup"
docker run --rm --env-file "$envs" -v "$volume:/var/lib/postgresql/data" --entrypoint bash "$image" -c '
  set -e
  chown postgres:postgres /var/lib/postgresql/data && chmod 700 /var/lib/postgresql/data
  gosu postgres wal-g backup-fetch /var/lib/postgresql/data "$BACKUP_NAME"
  gosu postgres touch /var/lib/postgresql/data/recovery.signal
  {
    echo "restore_command = '"'"'wal-g wal-fetch %f %p'"'"'"
    if [ -n "$TARGET_TIME" ]; then
      echo "recovery_target_time = '"'"'$TARGET_TIME'"'"'"
      echo "recovery_target_action = '"'"'promote'"'"'"
    fi
  } | gosu postgres tee -a /var/lib/postgresql/data/postgresql.auto.conf >/dev/null
'

echo "replay WAL${target_time:+ up to $target_time} and open"
dc up -d db
for _ in $(seq 1 360); do
  if docker exec "${project}-db-1" pg_isready -U postgres -q 2>/dev/null &&
    [ "$(docker exec "${project}-db-1" psql -X -At -U postgres -c 'select not pg_is_in_recovery()' 2>/dev/null)" = t ]; then
    break
  fi
  sleep 5
done
[ "$(docker exec "${project}-db-1" psql -X -At -U postgres -c 'select not pg_is_in_recovery()' 2>/dev/null)" = t ] || {
  echo "database did not finish recovery; see: docker logs ${project}-db-1" >&2
  exit 1
}

# Recovery settings are one-shot; remove them so a later restart is a normal start.
docker exec -u postgres "${project}-db-1" psql -X -q -U postgres \
  -c 'alter system reset restore_command' -c 'alter system reset recovery_target_time' \
  -c 'alter system reset recovery_target_action' -c 'select pg_reload_conf()' >/dev/null

echo "organizations: $(docker exec "${project}-db-1" psql -X -At -U postgres -c 'select count(*) from public.organizations')"
echo "start services"
dc up -d
echo "restored. Start a fresh full backup now, so the new timeline has its own base:"
echo "  $gdm/bin/backup.sh base"
