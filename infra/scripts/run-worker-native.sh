#!/usr/bin/env bash
# Runs crm-worker from source against the local compose database (port 56432) and the
# native crm-api (56081). Metrics and health on 127.0.0.1:56101.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
set -a
# shellcheck disable=SC1091
source "$root/infra/compose/local.env"
set +a
export DATABASE_URL="postgres://crm_worker:${CRM_WORKER_DB_PASSWORD}@127.0.0.1:56432/postgres"
export CRM_API_URL="${CRM_API_URL:-http://127.0.0.1:56081}"
export METRICS_ADDR="${METRICS_ADDR:-127.0.0.1:56101}"
export TIGRIS_ENDPOINT="${TIGRIS_ENDPOINT:-https://t3.storage.dev}"
export IVR_RECORDING_ALLOWED_HOSTS="${IVR_RECORDING_ALLOWED_HOSTS:-rest.telecmi.com}"
export RUST_LOG="${RUST_LOG:-info,sqlx=warn}"
exec cargo run --manifest-path "$root/backend/Cargo.toml" -p crm-worker --offline -q -- serve
