#!/usr/bin/env bash
# Database backups on the main server (WAL-G to the backup bucket). deploy.sh installs it as
# /opt/gdm/bin/backup.sh and adds the deploy user's crontab entries:
#   backup.sh base     daily full backup, then keep the newest BACKUP_RETAIN_FULL (default 14)
#   backup.sh verify   weekly: restore the latest backup into a throwaway container and check
#                      it opens with real data
#   backup.sh list     show the backups in the bucket
# Between full backups Postgres ships every WAL segment itself (archive_command), so a
# restore can reach any moment up to about a minute ago.
#
# Results go to node-exporter's textfile folder, where the BackupLate and
# BackupRestoreCheckFailed alerts read them. Exit status is non-zero on any failure.
set -euo pipefail
gdm="${GDM_DIR:-/opt/gdm}"
db="${DB_CONTAINER:-gdm-db-1}"
metrics_dir="${METRICS_DIR:-/var/lib/node_exporter}"
env_file="$gdm/prod.env"

value() { grep -E "^$1=" "$env_file" | tail -n 1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/'; }

metric() {
  # metric <file stem> <lines...>: atomic write so node-exporter never reads half a file
  local stem="$1"
  shift
  [ -d "$metrics_dir" ] || return 0
  printf '%s\n' "$@" >"$metrics_dir/$stem.prom.tmp"
  mv "$metrics_dir/$stem.prom.tmp" "$metrics_dir/$stem.prom"
}

[ -n "$(value WALG_S3_PREFIX)" ] || {
  echo "WALG_S3_PREFIX is empty in $env_file: off-site backups are not configured" >&2
  exit 1
}

walg() {
  # WAL-G runs inside the database container, which already has the bucket settings.
  docker exec -u postgres -e PGHOST=/var/run/postgresql -e PGUSER=postgres "$db" wal-g "$@"
}

base() {
  local started
  started="$(date +%s)"
  echo "$(date -Is) full backup"
  walg backup-push /var/lib/postgresql/data
  walg delete retain FULL "$(value BACKUP_RETAIN_FULL | grep -E '^[0-9]+$' || echo 14)" --confirm
  metric gdm_backup \
    "# HELP gdm_backup_last_success_timestamp_seconds When the last full backup finished." \
    "# TYPE gdm_backup_last_success_timestamp_seconds gauge" \
    "gdm_backup_last_success_timestamp_seconds $(date +%s)" \
    "# HELP gdm_backup_last_duration_seconds How long the last full backup took." \
    "# TYPE gdm_backup_last_duration_seconds gauge" \
    "gdm_backup_last_duration_seconds $(($(date +%s) - started))"
  echo "$(date -Is) full backup done"
}

verify() {
  local name="gdm-restore-check" volume="gdm-restore-check-data" image envs ok=0
  image="$(docker inspect -f '{{.Config.Image}}' "$db")"
  envs="$(mktemp)"
  # Only the bucket settings, never the whole prod.env.
  chmod 600 "$envs"
  for key in WALG_S3_PREFIX WALG_LIBSODIUM_KEY WALG_LIBSODIUM_KEY_TRANSFORM WALG_COMPRESSION_METHOD \
    AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_ENDPOINT AWS_REGION AWS_S3_FORCE_PATH_STYLE; do
    docker exec "$db" printenv "$key" 2>/dev/null | sed "s/^/$key=/" >>"$envs" || true
  done
  cleanup() {
    docker rm -f "$name" >/dev/null 2>&1 || true
    docker volume rm -f "$volume" >/dev/null 2>&1 || true
    rm -f "$envs"
  }
  # A copy left by an interrupted run is removed first; this run's copy is removed on return.
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm -f "$volume" >/dev/null 2>&1 || true
  trap cleanup RETURN

  echo "$(date -Is) restore check: fetch latest backup"
  # Capped so a restore test never competes with the live database.
  docker run --rm --env-file "$envs" -v "$volume:/var/lib/postgresql/data" --cpus 1 --memory 2g \
    --entrypoint bash "$image" -c '
      set -e
      chown postgres:postgres /var/lib/postgresql/data && chmod 700 /var/lib/postgresql/data
      gosu postgres wal-g backup-fetch /var/lib/postgresql/data LATEST
      gosu postgres touch /var/lib/postgresql/data/recovery.signal
      cat >>/var/lib/postgresql/data/postgresql.auto.conf <<CONF
restore_command = '"'"'wal-g wal-fetch %f %p'"'"'
archive_mode = off
CONF
    '

  echo "$(date -Is) restore check: replay WAL and open"
  # On Docker's default bridge, not the gdm networks: it reaches the bucket to fetch WAL
  # (which also proves the WAL archive has no gaps) but no live service by name. With no
  # recovery target it replays every archived segment, then opens for writes.
  # WAL replay refuses to start when these are lower than on the server that wrote the WAL,
  # so they are copied from the live database; only memory is kept small.
  local limits=() setting value
  for setting in max_connections max_worker_processes max_wal_senders max_prepared_transactions \
    max_locks_per_transaction; do
    value="$(docker exec "$db" psql -X -At -U postgres -c "show $setting")"
    limits+=(-c "$setting=$value")
  done
  docker run -d --name "$name" --env-file "$envs" -v "$volume:/var/lib/postgresql/data" \
    --cpus 1 --memory 2g "$image" \
    postgres -c archive_mode=off -c shared_buffers=256MB "${limits[@]}" >/dev/null
  for _ in $(seq 1 180); do
    if docker exec "$name" pg_isready -U postgres -q 2>/dev/null &&
      [ "$(docker exec "$name" psql -X -At -U postgres -c 'select not pg_is_in_recovery()' 2>/dev/null)" = t ]; then
      ok=1
      break
    fi
    [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" = true ] || break
    sleep 5
  done

  local orgs=0 users=0
  if [ "$ok" = 1 ]; then
    orgs="$(docker exec "$name" psql -X -At -U postgres -c 'select count(*) from public.organizations' 2>/dev/null || echo 0)"
    users="$(docker exec "$name" psql -X -At -U postgres -c 'select count(*) from auth.users' 2>/dev/null || echo 0)"
    [ "${orgs:-0}" -gt 0 ] && [ "${users:-0}" -gt 0 ] || ok=0
  else
    docker logs --tail 30 "$name" >&2 || true
  fi
  metric gdm_backup_restore \
    "# HELP gdm_backup_restore_check_ok 1 when the latest backup restored and held data." \
    "# TYPE gdm_backup_restore_check_ok gauge" \
    "gdm_backup_restore_check_ok $ok" \
    "# HELP gdm_backup_restore_check_timestamp_seconds When the restore check last ran." \
    "# TYPE gdm_backup_restore_check_timestamp_seconds gauge" \
    "gdm_backup_restore_check_timestamp_seconds $(date +%s)"
  echo "$(date -Is) restore check: ok=$ok organizations=$orgs users=$users"
  [ "$ok" = 1 ]
}

case "${1:-}" in
  base) base ;;
  verify) verify ;;
  list) walg backup-list --detail ;;
  *) echo "usage: backup.sh base|verify|list" >&2; exit 2 ;;
esac
