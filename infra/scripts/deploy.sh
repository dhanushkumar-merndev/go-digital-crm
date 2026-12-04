#!/usr/bin/env bash
# Deploys one release to the servers Terraform created.
#
#   cd infra/terraform/envs/production && terraform output -json inventory > inventory.json
#   infra/scripts/deploy.sh --inventory infra/terraform/envs/production/inventory.json \
#     --env-file infra/compose/prod.env --tag <git sha>          [--init-db] [--dry-run]
#
# What it does:
#   1. Writes per-server settings (node.env): role, private address, upstream lists, the
#      database host for app servers, the address other WhatsApp copies forward to.
#   2. Copies compose.prod.yml, the Caddyfile, monitoring config and the database scripts
#      to /opt/gdm on each server. Secrets go only where they are used: app servers get
#      placeholders for main-only secrets, crm-api gets prod.env minus those.
#   3. Main server first: start Postgres, load it (--init-db, an empty database) or apply
#      pending changes (db-migrate.sh), then restart each service and wait for its health.
#   4. App servers one at a time, so Caddy keeps sending traffic to the others.
# Single server: an inventory with no apps runs everything on main, and nothing listens
# outside the machine except Caddy.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"

inventory=""
env_file=""
tag=""
init_db=0
dry=0
ssh_user="deploy"
while [ $# -gt 0 ]; do
  case "$1" in
    --inventory) inventory="$2"; shift ;;
    --env-file) env_file="$2"; shift ;;
    --tag) tag="$2"; shift ;;
    --init-db) init_db=1 ;;
    --dry-run) dry=1 ;;
    --ssh-user) ssh_user="$2"; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
[ -f "$inventory" ] || { echo "--inventory FILE (terraform output -json inventory)" >&2; exit 2; }
[ -f "$env_file" ] || { echo "--env-file FILE (filled copy of infra/compose/prod.env.example)" >&2; exit 2; }
[[ "$tag" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || { echo "--tag must be an image tag such as a git sha" >&2; exit 2; }
for tool in jq ssh rsync envsubst; do
  command -v "$tool" >/dev/null || { echo "needs $tool" >&2; exit 2; }
done

# Read the values deploy.sh itself needs, without exporting the whole file to this shell.
env_value() { { grep -E "^$1=" "$env_file" || true; } | tail -n 1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/'; }
domain="$(env_value CRM_DOMAIN)"
[ -n "$domain" ] || { echo "CRM_DOMAIN is empty in $env_file" >&2; exit 2; }
for required in POSTGRES_PASSWORD CRM_API_DB_PASSWORD CRM_WORKER_DB_PASSWORD CRM_WHATSAPP_DB_PASSWORD \
  VOICE_DB_PASSWORD METRICS_DB_PASSWORD JWT_SIGNING_KEY SERVICE_ROLE_KEY INTEGRATION_ENCRYPTION_KEY \
  PERSONAL_WHATSAPP_SIGNING_SECRET PERSONAL_WHATSAPP_ENCRYPTION_KEY IMAGE_REGISTRY; do
  [ -n "$(env_value "$required")" ] || { echo "$required is empty in $env_file" >&2; exit 2; }
done

if [ -n "$(env_value WALG_S3_PREFIX)" ]; then
  for required in BACKUP_ACCESS_KEY_ID BACKUP_SECRET_ACCESS_KEY BACKUP_ENDPOINT BACKUP_ENCRYPTION_KEY; do
    [ -n "$(env_value "$required")" ] || { echo "$required is empty but WALG_S3_PREFIX is set" >&2; exit 2; }
  done
else
  echo "warning: WALG_S3_PREFIX is empty, so no off-site backups (the BackupLate alert will fire)" >&2
fi
if [ -z "$(env_value HEALTHCHECKS_PING_URL)" ]; then
  echo "warning: HEALTHCHECKS_PING_URL is empty, so nobody is told when the main server itself is down" >&2
fi

main_ip="$(jq -r '.main.public_ip' "$inventory")"
main_private="$(jq -r '.main.private_ip // empty' "$inventory")"
app_count="$(jq '.apps | length' "$inventory")"
[ -n "$main_ip" ] && [ "$main_ip" != null ] || { echo "inventory has no main.public_ip" >&2; exit 2; }
if [ "$app_count" -gt 0 ] && [ -z "$main_private" ]; then
  echo "app servers need main.private_ip (is the private network attached?)" >&2
  exit 2
fi

# Secrets only the main server's database, backups, monitoring and voice server use.
main_only='HEALTHCHECKS_PING_URL|POSTGRES_PASSWORD|VOICE_DB_PASSWORD|METRICS_DB_PASSWORD|GRAFANA_ADMIN_PASSWORD|BACKUP_[A-Z_]+|WALG_S3_PREFIX|ALERT_SMTP_PASSWORD|PLIVO_[A-Z_]+|VOICE_BUCKET|VOICE_LLM_[A-Z_]+'
# crm-api never needs these either, nor the other services' database logins.
api_deny="$main_only|CRM_WORKER_DB_PASSWORD|CRM_WHATSAPP_DB_PASSWORD|PERSONAL_WHATSAPP_ENCRYPTION_KEY|REGISTRY_[A-Z_]+|ALERT_[A-Z_]+"

stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

# ---- per-server files -----------------------------------------------------------------

stage_common() {
  local dir="$1"
  mkdir -p "$dir/secrets"
  cp "$root/infra/compose/compose.prod.yml" "$dir/"
  # Every server runs alloy, which ships its container logs to Loki on the main server.
  mkdir -p "$dir/monitoring"
  cp "$root/infra/compose/monitoring/alloy.alloy" "$dir/monitoring/"
  grep -Ev "^($api_deny)=" "$env_file" >"$dir/api.env"
}

# Database files go to the main server only; app servers never touch the schema.
stage_db() {
  local dir="$1"
  mkdir -p "$dir/db/infra/scripts" "$dir/db/backend/db/platform" "$dir/db/backend/db/migrations"
  cp "$root/infra/scripts/db-migrate.sh" "$root/infra/scripts/db-load.sh" "$dir/db/infra/scripts/"
  cp "$root"/backend/db/platform/*.sql "$dir/db/backend/db/platform/"
  cp "$root"/backend/db/migrations/*.sql "$dir/db/backend/db/migrations/" 2>/dev/null || true
}

target_json() {
  # target_json <file> <local target> <port on app servers>
  local file="$1" local_target="$2" port="$3"
  jq -n --arg local "$local_target" --arg port "$port" --argjson apps "$(jq '[.apps[].private_ip]' "$inventory")" \
    '[{targets: ([$local] + [$apps[] | "\(.):\($port)"]), labels: {}}]' >"$file"
}

main_dir="$stage/main"
stage_common "$main_dir"
stage_db "$main_dir"
cp "$root/infra/compose/Caddyfile.prod" "$main_dir/"
mkdir -p "$main_dir/monitoring/targets" "$main_dir/grafana"
for file in prometheus.yml alerts.yml blackbox.yml loki.yml pg-queries.yml; do
  cp "$root/infra/compose/monitoring/$file" "$main_dir/monitoring/"
done
cp -r "$root/infra/compose/monitoring/loki-rules" "$main_dir/monitoring/"
cp -r "$root/infra/compose/grafana/." "$main_dir/grafana/"
cp "$root/backend/db/schema.sql" "$root/backend/db/reference.sql" "$main_dir/db/backend/db/"
mkdir -p "$main_dir/bin"
cp "$root/infra/scripts/backup.sh" "$root/infra/scripts/restore.sh" "$main_dir/bin/"
chmod 755 "$main_dir/bin/"*.sh
target_json "$main_dir/monitoring/targets/crm-api.json" crm-api:8080 8080
target_json "$main_dir/monitoring/targets/crm-worker.json" crm-worker:9100 9101
target_json "$main_dir/monitoring/targets/crm-whatsapp.json" crm-whatsapp:10000 10000
target_json "$main_dir/monitoring/targets/node.json" node-exporter:9100 9102
target_json "$main_dir/monitoring/targets/cadvisor.json" cadvisor:8080 9103
# What blackbox-exporter checks from outside: the site, the API and sign-in.
jq -n --arg d "$domain" '[{targets: ["https://\($d)/", "https://\($d)/health", "https://\($d)/auth/v1/health"], labels: {}}]' \
  >"$main_dir/monitoring/targets/probe.json"
(
  export ALERT_SMTP_HOST ALERT_EMAIL_FROM ALERT_SMTP_USER ALERT_EMAIL_TO
  ALERT_SMTP_HOST="$(env_value ALERT_SMTP_HOST)"
  ALERT_EMAIL_FROM="$(env_value ALERT_EMAIL_FROM)"
  ALERT_SMTP_USER="$(env_value ALERT_SMTP_USER)"
  ALERT_EMAIL_TO="$(env_value ALERT_EMAIL_TO)"
  envsubst '${ALERT_SMTP_HOST} ${ALERT_EMAIL_FROM} ${ALERT_SMTP_USER} ${ALERT_EMAIL_TO}' \
    <"$root/infra/compose/monitoring/alertmanager.yml.tmpl" >"$main_dir/monitoring/alertmanager.yml"
)
env_value ALERT_SMTP_PASSWORD >"$main_dir/secrets/smtp_password"
# Alertmanager reads the dead-man ping URL from a file; a closed local port when unset, so
# the config stays valid and the warning above is the reminder.
ping_url="$(env_value HEALTHCHECKS_PING_URL)"
printf '%s' "${ping_url:-http://127.0.0.1:9/healthchecks-not-configured}" >"$main_dir/secrets/healthchecks_url"
cp "$env_file" "$main_dir/prod.env"

api_upstreams="crm-api:8080"
web_upstreams="web:3000"
for ip in $(jq -r '.apps[].private_ip' "$inventory"); do
  api_upstreams="$api_upstreams $ip:8080"
  web_upstreams="$web_upstreams $ip:3000"
done
{
  echo "IMAGE_TAG=$tag"
  echo "COMPOSE_PROFILES=main"
  # Alone, the main server publishes app ports on loopback only; with app servers, on the
  # private network so they can reach the database, voice server and WhatsApp copies.
  if [ "$app_count" -gt 0 ]; then
    echo "PRIVATE_IP=$main_private"
    echo "WHATSAPP_ADVERTISE_URL=http://$main_private:10000"
  else
    echo "PRIVATE_IP=127.0.0.1"
    echo "WHATSAPP_ADVERTISE_URL="
  fi
  echo "DB_HOST=db"
  echo "API_UPSTREAMS=$api_upstreams"
  echo "WEB_UPSTREAMS=$web_upstreams"
  echo "NODE_NAME=main"
  echo "LOKI_URL=http://loki:3100/loki/api/v1/push"
} >"$main_dir/node.env"

for idx in $(seq 0 $((app_count - 1))); do
  ip="$(jq -r ".apps[$idx].private_ip" "$inventory")"
  dir="$stage/app-$idx"
  stage_common "$dir"
  # Compose checks every ${VAR:?} even for services this server never starts, so main-only
  # secrets are present as placeholders rather than real values.
  sed -E "s/^($main_only)=.*/\1=unused-on-app-server/" "$env_file" >"$dir/prod.env"
  {
    echo "IMAGE_TAG=$tag"
    echo "COMPOSE_PROFILES="
    echo "PRIVATE_IP=$ip"
    echo "DB_HOST=$main_private"
    echo "VOICE_API_URL=http://$main_private:8081"
    echo "WHATSAPP_ADVERTISE_URL=http://$ip:10000"
    echo "NODE_NAME=app-$idx"
    echo "LOKI_URL=http://$main_private:3100/loki/api/v1/push"
  } >"$dir/node.env"
done

# Secrets are owner-only from the moment they are staged (the staging folder is 700 too).
find "$stage" -type f \( -name '*.env' -o -path '*/secrets/*' \) -exec chmod 600 {} +

if [ "$dry" = 1 ]; then
  echo "dry run: staged files in $stage (kept)"
  trap - EXIT
  find "$stage" -maxdepth 2 -type f -name '*.env' -print
  exit 0
fi

# ---- ship and run ---------------------------------------------------------------------

ssh_opts=(-o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new)

ship() {
  local dir="$1" host="$2"
  chmod 600 "$dir/prod.env" "$dir/api.env"
  # Alertmanager runs as "nobody" inside its container, so this one file is world-readable;
  # /opt/gdm is the deploy user's folder and nobody else logs in to the server.
  [ -f "$dir/secrets/smtp_password" ] && chmod 644 "$dir/secrets/smtp_password"
  [ -f "$dir/secrets/healthchecks_url" ] && chmod 644 "$dir/secrets/healthchecks_url"
  # --delete keeps the server's copy exact, except what lives only on the server.
  rsync -a --delete --filter='P /role' --filter='P /backups/' \
    -e "ssh ${ssh_opts[*]}" "$dir/" "$ssh_user@$host:/opt/gdm/"
}

# Runs on a server. $1 = role, $2 = 1 to load an empty database.
remote() {
  # shellcheck disable=SC2087
  ssh "${ssh_opts[@]}" "$ssh_user@$1" bash -s -- "$2" "$3" <<'REMOTE'
set -euo pipefail
role="$1"
init_db="$2"
cd /opt/gdm
dc() { docker compose -f compose.prod.yml --env-file prod.env --env-file node.env "$@"; }

value() { { grep -E "^$1=" prod.env || true; } | tail -n 1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/'; }
user="$(value REGISTRY_USERNAME || true)"
if [ -n "$user" ]; then
  registry="$(value IMAGE_REGISTRY | cut -d/ -f1)"
  value REGISTRY_PASSWORD | docker login "$registry" -u "$user" --password-stdin >/dev/null
fi

wait_healthy() {
  local svc="$1" id state
  for _ in $(seq 1 90); do
    id="$(dc ps -q "$svc")"
    if [ -n "$id" ]; then
      state="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id")"
      case "$state" in
        healthy|running) echo "  $svc: $state"; return 0 ;;
        unhealthy|exited|dead) break ;;
      esac
    fi
    sleep 2
  done
  echo "  $svc did not become healthy; last log lines:" >&2
  dc logs --tail 40 "$svc" >&2 || true
  return 1
}

echo "pull"
dc pull --quiet

if [ "$role" = main ]; then
  dc up -d db
  wait_healthy db
  export DB_CONTAINER=gdm-db-1
  if [ "$init_db" != 1 ]; then
    # Logins follow prod.env on every deploy: new ones are created, changed passwords applied.
    { echo 'set client_min_messages = warning;'; cat db/backend/db/platform/01_service_logins.sql; } |
      docker exec -i gdm-db-1 psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 \
        -v crm_api_password="$(value CRM_API_DB_PASSWORD)" \
        -v crm_worker_password="$(value CRM_WORKER_DB_PASSWORD)" \
        -v crm_whatsapp_password="$(value CRM_WHATSAPP_DB_PASSWORD)" \
        -v voice_password="$(value VOICE_DB_PASSWORD)" \
        -v metrics_password="$(value METRICS_DB_PASSWORD)"
  fi
  if [ "$init_db" = 1 ]; then
    echo "load empty database"
    # </dev/null: this script arrives on ssh's stdin, and `docker exec -i` inside the
    # loaders would read (and swallow) the rest of it.
    db/infra/scripts/db-load.sh --env prod.env </dev/null
  else
    echo "apply pending database changes"
    db/infra/scripts/db-migrate.sh --root /opt/gdm/db </dev/null
  fi
  services="postgres-exporter crm-api crm-worker crm-whatsapp voice-server web caddy prometheus alertmanager grafana node-exporter"
  # The deploy user's own crontab (no root needed). Times are the server's clock (UTC).
  mkdir -p /opt/gdm/backups
  crontab - <<'CRON'
# GDM backups, managed by deploy.sh: full backup daily, test restore weekly, and each
# minute any backup asked for on the Super Admin Backups page.
30 21 * * * /opt/gdm/bin/backup.sh base >>/opt/gdm/backups/backup.log 2>&1
0 23 * * 6 /opt/gdm/bin/backup.sh verify >>/opt/gdm/backups/backup.log 2>&1
* * * * * /opt/gdm/bin/backup.sh pending >>/opt/gdm/backups/backup.log 2>&1
CRON
else
  services="crm-api crm-worker crm-whatsapp web node-exporter"
fi

for svc in $services; do
  echo "restart $svc"
  dc up -d --no-deps "$svc"
  wait_healthy "$svc"
done
# The Caddyfile is a single-file bind mount: the copy shipped above is a new file, and a
# running Caddy keeps reading the old one, while `up -d` sees no change and leaves it.
# Recreate it so routing and health-check changes take effect (about a second offline).
if [ "$role" = main ]; then
  echo "recreate caddy"
  dc up -d --no-deps --force-recreate caddy
  wait_healthy caddy
fi
dc ps --format 'table {{.Service}}\t{{.Status}}'
docker image prune -f >/dev/null
REMOTE
}

echo "== main $main_ip"
ship "$main_dir" "$main_ip"
remote "$main_ip" main "$init_db"

for idx in $(seq 0 $((app_count - 1))); do
  host="$(jq -r ".apps[$idx].public_ip" "$inventory")"
  echo "== app-$((idx + 1)) $host"
  ship "$stage/app-$idx" "$host"
  remote "$host" app 0
done

echo "deployed $tag to $((app_count + 1)) server(s): https://$domain"
