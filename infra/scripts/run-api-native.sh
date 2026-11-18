#!/usr/bin/env bash
# Runs crm-api from source against the local compose database (port 56432), for fast
# iteration without rebuilding the image. Listens on 127.0.0.1:56081 like the container.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
set -a
# shellcheck disable=SC1091
source "$root/infra/compose/local.env"
set +a
export DATABASE_URL="postgres://crm_api:${CRM_API_DB_PASSWORD}@127.0.0.1:56432/postgres"
export BIND_ADDR="${BIND_ADDR:-127.0.0.1:56081}"
export MAILPIT_URL="${MAILPIT_URL:-http://127.0.0.1:56025}"
# Files go to the Tigris dev bucket from local.env; invites land on the web app.
export TIGRIS_ENDPOINT="${TIGRIS_ENDPOINT:-https://t3.storage.dev}"
export APP_BASE_URL="${APP_BASE_URL:-$SITE_URL}"
export PUBLIC_CRM_BASE_URL="${PUBLIC_CRM_BASE_URL:-$SITE_URL}"
export PUBLIC_EDGE_FUNCTION_BASE_URL="${PUBLIC_EDGE_FUNCTION_BASE_URL:-http://$BIND_ADDR/functions/v1}"
export RUST_LOG="${RUST_LOG:-info,tower_http=warn,sqlx=warn}"
exec cargo run --manifest-path "$root/backend/Cargo.toml" -p crm-api --offline -q -- serve
