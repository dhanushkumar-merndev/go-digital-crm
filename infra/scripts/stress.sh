#!/usr/bin/env bash
# Capacity test at one server size, offline and free. Prints and saves how many users the
# size holds, and leaves Grafana running so the run can be read as graphs.
#
#   infra/scripts/stress.sh 4x16                 # sizes: infra/compose/stress/sizes/*.env
#   infra/scripts/stress.sh 2x8 --ramp=10,25,50,100 --step=60 --think=3000
#   infra/scripts/stress.sh down                 # stop the stack (keeps the clean snapshot)
#
# Grafana: http://127.0.0.1:56130 (dashboard "CRM capacity")   Prometheus: :56190
#
# What it does:
#   1. builds crm-api, crm-worker and crm-load from this checkout
#   2. writes a throwaway env file (random DB passwords, a throwaway encryption key, the
#      local JWT keys and the demo password), mode 600, outside the repo
#   3. starts Postgres; the first time, loads the schema and the Nov 13 data snapshot and
#      saves a clean copy of the volume; later runs restore that copy, so every run starts
#      from the same data and test leads never pile up
#   4. stops unless the network is internal, the database cannot reach the internet and no
#      provider key is set in crm-api or crm-worker
#   5. starts the server containers pinned to the size's cores, plus the monitoring
#   6. runs crm-load step by step and writes stress-results/<time>-<size>/summary.md
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
compose_dir="$root/infra/compose"
project=gdm-stress
clean_volume=gdm-stress-db-clean

size="${1:-}"
[ -n "$size" ] || { sed -n '2,8p' "$0"; exit 2; }
shift

env_file="${XDG_RUNTIME_DIR:-$HOME/.cache}/gdm-stress.env"
dc() { docker compose -p "$project" -f "$compose_dir/compose.stress.yml" --env-file "$env_file" "$@"; }

if [ "$size" = down ]; then
  [ -f "$env_file" ] && dc --profile load down --remove-orphans
  exit 0
fi

size_file="$compose_dir/stress/sizes/$size.env"
[ -f "$size_file" ] || { echo "no size $size; pick one of: $(ls "$compose_dir/stress/sizes" | sed 's/\.env//' | tr '\n' ' ')" >&2; exit 2; }
size_value() { grep -E "^$1=" "$size_file" | tail -n 1 | cut -d= -f2-; }
cores="$(size_value CORES)"

case "$size" in
  2x8) ramp=100,200,300,400,500,700 ;;
  4x16) ramp=200,400,600,800,1000,1400 ;;
  8x32) ramp=400,800,1200,1600,2000,2400 ;;
  12x40) ramp=600,1200,1800,2400,3000 ;;
  *) ramp=10,25,50,100 ;;
esac
step=60
think=3000
read_share=80
for arg in "$@"; do
  case "$arg" in
    --ramp=*) ramp="${arg#*=}" ;;
    --step=*) step="${arg#*=}" ;;
    --think=*) think="${arg#*=}" ;;
    --read-share=*) read_share="${arg#*=}" ;;
    *) echo "unknown option $arg" >&2; exit 2 ;;
  esac
done

# ---------------------------------------------------------------- 2. throwaway env
# Values are copied as text and never printed. Sourcing local.env would run any $ or `.
copy_value() { grep -E "^$1=" "$2" | tail -n 1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/'; }
random() { head -c 24 /dev/urandom | base64 | tr -d '/+=' | head -c 32; }
umask 077
mkdir -p "$(dirname "$env_file")"
{
  cat "$size_file"
  for name in POSTGRES_PASSWORD CRM_API_DB_PASSWORD CRM_WORKER_DB_PASSWORD CRM_WHATSAPP_DB_PASSWORD VOICE_DB_PASSWORD METRICS_DB_PASSWORD; do
    # Keep the passwords the clean snapshot was made with.
    old=""
    [ -f "$env_file" ] && old="$(copy_value "$name" "$env_file" || true)"
    echo "$name=${old:-$(random)}"
  done
  for name in JWT_SIGNING_KEY JWT_PUBLIC_KEY ANON_KEY SERVICE_ROLE_KEY; do
    echo "$name=$(copy_value "$name" "$compose_dir/local.env")"
  done
  echo "DEMO_TEST_PASSWORD=$(copy_value DEMO_TEST_PASSWORD "$root/.env")"
  # A fresh key: stored connector secrets do not decrypt, so nothing real can be used.
  echo "INTEGRATION_ENCRYPTION_KEY=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=')"
  # Accepted only by fake-brevo and fake-meta.
  echo "FAKE_PROVIDER_KEY=$(random)"
} >"$env_file.new"
mv "$env_file.new" "$env_file"
umask 022

stamp="$(date +%Y-%m-%d-%H%M)"
out="$root/stress-results/$stamp-$size"
mkdir -p "$out"

# ---------------------------------------------------------------- 1. images
echo "== building images"
# One image at a time with half the cores (capped by free memory), as build-images.sh does:
# five full-speed Rust builds together freeze the machine the test runs on.
jobs="${JOBS:-$(( $(nproc) / 2 ))}"
by_memory=$(( $(awk '/MemAvailable/ {print int($2 / 1048576)}' /proc/meminfo) / 3 ))
[ -n "${JOBS:-}" ] || [ "$jobs" -le "$by_memory" ] || jobs="$by_memory"
[ "$jobs" -ge 1 ] || jobs=1
for svc in crm-api crm-worker load fake-brevo fake-meta; do
  nice -n 19 docker compose -p "$project" -f "$compose_dir/compose.stress.yml" --env-file "$env_file" \
    --profile load build --build-arg "CARGO_BUILD_JOBS=$jobs" "$svc" >>"$out/build.log" 2>&1 \
    || { tail -30 "$out/build.log"; exit 1; }
done

# ---------------------------------------------------------------- 3. clean data
dc --profile load down --remove-orphans >/dev/null 2>&1 || true
data_volume="${project}_db-data"
if docker volume inspect "$clean_volume" >/dev/null 2>&1; then
  echo "== restoring the clean snapshot"
  docker volume rm -f "$data_volume" >/dev/null 2>&1 || true
  docker volume create "$data_volume" >/dev/null
  docker run --rm -v "$clean_volume":/from:ro -v "$data_volume":/to pgvector/pgvector:0.8.7-pg17 \
    bash -c 'cp -a /from/. /to/'
  dc up -d --wait db
  # The env file lives in /run/user and is gone after a reboot, while the snapshot keeps the
  # passwords it was made with. Re-apply the current ones over the local socket so the
  # services can always log in.
  docker exec -i "$project-db-1" psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 \
    -v crm_api_password="$(copy_value CRM_API_DB_PASSWORD "$env_file")" \
    -v crm_worker_password="$(copy_value CRM_WORKER_DB_PASSWORD "$env_file")" \
    -v crm_whatsapp_password="$(copy_value CRM_WHATSAPP_DB_PASSWORD "$env_file")" \
    -v voice_password="$(copy_value VOICE_DB_PASSWORD "$env_file")" \
    -v metrics_password="$(copy_value METRICS_DB_PASSWORD "$env_file")" \
    <"$root/backend/db/platform/01_service_logins.sql" >/dev/null
  printf '%s\n' "select format('alter role postgres password %L', :'pw') \gexec" \
    | docker exec -i "$project-db-1" psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 \
      -v pw="$(copy_value POSTGRES_PASSWORD "$env_file")" >/dev/null
else
  echo "== first run: loading schema and data snapshot (a few minutes)"
  docker volume rm -f "$data_volume" >/dev/null 2>&1 || true
  dc up -d --wait db
  DB_CONTAINER="$project-db-1" "$root/infra/scripts/db-load.sh" --data --env "$env_file" >"$out/db-load.log" 2>&1 \
    || { tail -30 "$out/db-load.log"; exit 1; }
  dc stop db >/dev/null
  docker volume create "$clean_volume" >/dev/null
  docker run --rm -v "$data_volume":/from:ro -v "$clean_volume":/to pgvector/pgvector:0.8.7-pg17 \
    bash -c 'cp -a /from/. /to/'
  dc up -d --wait db
fi
# The snapshot holds the schema from when it was made. Apply every later migration, so a run
# always measures the database code in this checkout.
DB_CONTAINER="$project-db-1" "$root/infra/scripts/db-migrate.sh" >"$out/migrate.log" 2>&1 \
  || { tail -30 "$out/migrate.log"; exit 1; }
echo "   $(tail -n 1 "$out/migrate.log")"

# ---------------------------------------------------------------- 4. safety
echo "== safety checks"
internal="$(docker network inspect "${project}_offline" --format '{{.Internal}}')"
[ "$internal" = true ] || { echo "STOP: network ${project}_offline is not internal" >&2; exit 1; }
if docker exec "$project-db-1" timeout 5 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null; then
  echo "STOP: the database container reached the internet" >&2; exit 1
fi
dc up -d --wait crm-api crm-worker caddy
for service in crm-api crm-worker; do
  # The fake key is allowed: it is only accepted by fake-brevo and fake-meta.
  if docker inspect "$project-$service-1" --format '{{range .Config.Env}}{{println .}}{{end}}' \
    | grep -vxF "BREVO_API_KEY=$(copy_value FAKE_PROVIDER_KEY "$env_file")" \
    | grep -E '^(BREVO_API_KEY|META_[A-Z_]*TOKEN|META_APP_SECRET|PLIVO_AUTH_[A-Z]*|GROQ_API_KEY|SARVAM_API_KEY|OPENROUTER_API_KEY|MSG91_[A-Z_]*KEY|GOOGLE_CLIENT_SECRET)=.+' >/dev/null; then
    echo "STOP: $service has a provider key set" >&2; exit 1
  fi
  if docker inspect "$project-$service-1" --format '{{range .Config.Env}}{{println .}}{{end}}' \
    | grep -E '^(BREVO_API_URL|META_GRAPH_BASE_URL)=' | grep -vE '=http://fake-(brevo|meta):8080' >/dev/null; then
    echo "STOP: $service points a provider at a real host" >&2; exit 1
  fi
done
echo "   network internal, no internet, no provider keys"

# ---------------------------------------------------------------- 5. monitoring
dc up -d postgres-exporter cadvisor prometheus grafana >/dev/null
echo "== Grafana: http://127.0.0.1:56130  (set 'Server vCPUs' to $cores)"

# ---------------------------------------------------------------- 6. load
echo "== load: size $size, steps $ramp users, ${step}s each, ${think} ms between actions"
started="$(date +%s)"
docker rm -f "$project-load" >/dev/null 2>&1 || true
set +e
dc --profile load run --rm --name "$project-load" load \
  "--ramp=$ramp" "--step=$step" "--think=$think" "--read-share=$read_share" | tee "$out/load.txt"
load_status=${PIPESTATUS[0]}
set -e
ended="$(date +%s)"
sleep 6

# Per-step server CPU and memory, from Prometheus over the run window.
query() {
  curl -fsS --get "http://127.0.0.1:56190/api/v1/query_range" \
    --data-urlencode "query=$1" --data-urlencode "start=$started" \
    --data-urlencode "end=$ended" --data-urlencode "step=5"
}
server='container_label_com_docker_compose_project="gdm-stress",container_label_com_docker_compose_service=~"db|crm-api|crm-worker|caddy"'
query "max(crm_load_stage_users)" >"$out/prom-stage.json"
query "sum(rate(container_cpu_usage_seconds_total{$server}[30s]))" >"$out/prom-cpu.json"
query "sum(rate(container_cpu_usage_seconds_total{${server/db|crm-api|crm-worker|caddy/db}}[30s]))" >"$out/prom-dbcpu.json"
query "sum(container_memory_working_set_bytes{${server/db|crm-api|crm-worker|caddy/db}})" >"$out/prom-dbmem.json"

python3 -I "$root/infra/scripts/stress_summary.py" "$out" "$size" "$cores" "$think" "$read_share" "$step"
echo "== saved $out/summary.md"
echo "   the stack keeps running for Grafana; stop it with: infra/scripts/stress.sh down"
exit "$load_status"
