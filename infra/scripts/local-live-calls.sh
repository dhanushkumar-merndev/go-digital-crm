#!/usr/bin/env bash
# Switch the LOCAL stack's calling between the fakes and the real Plivo + Sarvam + Groq.
#
#   local-live-calls.sh on <https-tunnel-url> <your-mobile>[,<another-mobile>]
#   local-live-calls.sh off
#   local-live-calls.sh status
#
# `on` restarts voice-server, crm-worker and crm-api with the keys in infra/compose/live-calls.env
# (gitignored) and PUBLIC_BASE_URL set to your tunnel, which must forward to Caddy
# (cloudflared tunnel --url http://127.0.0.1:56080). The voice server may then ring ONLY the
# numbers you list: every outbound path (customer, staff mobile leg, AI call, campaign) checks
# CALL_ALLOWED_PREFIXES, so a demo profile or lead number can never be dialled by mistake.
# Live mode also gives crm-api the Meta API version, so Official WhatsApp sends reach Meta
# with the dealership's own connected account. `off` puts everything back on the fakes. Nothing here places a call or changes the Plivo account.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/../compose" && pwd)"
keys="$here/live-calls.env"
compose=(docker compose -p gdm-local -f "$here/compose.local.yml" --env-file "$here/local.env")
services=(voice-server crm-worker crm-api)
db=gdm-local-db-1

die() { echo "error: $*" >&2; exit 1; }

sql() { docker exec -i "$db" psql -X -q -At -U postgres -d postgres -c "$1"; }

# Anything that would start dialling by itself the moment real calls are possible.
auto_dial_check() {
  local busy
  busy="$(sql "select
      (select count(*) from public.auto_call_dialers where enabled and paused_reason is null)
    + (select count(*) from public.auto_call_campaigns where status = 'RUNNING')
    + (select count(*) from public.auto_call_campaign_leads where status in ('QUEUED','CALLING'))
    + (select count(*) from voice.campaigns where status = 'running')
    + (select count(*) from voice.campaign_leads where status in ('pending','calling','retry'))")"
  [ "$busy" = 0 ] || die "$busy auto-dial item(s) are switched on or queued (AI dialer or campaign).
Pause them first; they would ring real numbers as soon as live mode starts."
}

case "${1:-}" in
  on)
    url="${2:-}"; numbers="${3:-}"
    [[ "$url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/?$ ]] \
      || die "give the tunnel's https address, e.g. https://abc-def.trycloudflare.com"
    [ -n "$numbers" ] || die "give the mobile number(s) you own that may be rung, e.g. +919876543210"
    IFS=',' read -ra list <<<"$numbers"
    for n in "${list[@]}"; do
      [[ "$n" =~ ^\+91[6-9][0-9]{9}$ ]] || die "'$n' is not a full Indian mobile like +919876543210"
    done
    [ -f "$keys" ] || die "missing $keys"
    for k in PLIVO_AUTH_ID PLIVO_AUTH_TOKEN PLIVO_FROM_NUMBER SARVAM_API_KEY GROQ_API_KEY \
      META_GRAPH_API_VERSION GROQ_ANALYSIS_MODEL; do
      grep -qE "^$k=.+" "$keys" || die "$k is empty in live-calls.env"
    done
    auto_dial_check
    # A fake-line export left in this shell would override the keys file.
    unset PUBLIC_EDGE_FUNCTION_BASE_URL PLIVO_API_BASE PLIVO_AUTH_ID PLIVO_AUTH_TOKEN PLIVO_FROM_NUMBER SARVAM_API_KEY GROQ_API_KEY \
      META_GRAPH_API_VERSION META_TEMPLATE_LANGUAGE GROQ_ANALYSIS_MODEL
    url="${url%/}"
    echo "Live calling ON: tunnel $url, may ring only: $numbers"
    VOICE_PROVIDER_MODE=sarvam VOICE_PUBLIC_BASE_URL="$url/voice" \
      PUBLIC_EDGE_FUNCTION_BASE_URL="$url/functions/v1" \
      VOICE_CALL_ALLOWED_PREFIXES="$numbers" \
      "${compose[@]}" --env-file "$keys" up -d --no-deps --force-recreate "${services[@]}"
    ;;
  off)
    # The fake line: fake-plivo signs its webhooks with its own token, so reuse it. The
    # platform number +918000000002 is the one the local demo uses for AI calls.
    token="$(docker exec gdm-local-fake-plivo-1 printenv PLIVO_AUTH_TOKEN 2>/dev/null)" \
      || die "fake-plivo is not running; start the stack with --profile fakes first"
    echo "Live calling OFF: back to fake-plivo"
    PLIVO_API_BASE=http://fake-plivo:8080 PLIVO_AUTH_ID=FAKEACCOUNT PLIVO_AUTH_TOKEN="$token" \
      PLIVO_FROM_NUMBER=+918000000002 SARVAM_API_KEY= GROQ_API_KEY= GROQ_ANALYSIS_MODEL= \
      META_GRAPH_API_VERSION= META_TEMPLATE_LANGUAGE= \
      PUBLIC_EDGE_FUNCTION_BASE_URL=http://127.0.0.1:56080/functions/v1 \
      "${compose[@]}" up -d --no-deps --force-recreate "${services[@]}"
    ;;
  status)
    docker exec gdm-local-voice-server-1 printenv \
      | grep -E '^(PROVIDER_MODE|PUBLIC_BASE_URL|PLIVO_API_BASE|CALL_ALLOWED_PREFIXES)=' || true
    ;;
  *)
    sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
