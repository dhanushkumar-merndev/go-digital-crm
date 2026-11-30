#!/usr/bin/env bash
# Live security probe against a running stack (local, staging or production).
#
#   infra/scripts/security-probe.sh [base-url]        default http://127.0.0.1:56080
#
# Env:
#   ANON_KEY                the public anon key (required for the database checks)
#   PROBE_EMAIL / PROBE_PASSWORD
#                           a throwaway account for the refresh-token replay check (it ends
#                           that account's session); skipped when unset
#   PROBE_EXPECT_IP_LIMIT=1 also check the per-address limit. From inside the server's own
#                           network every address is exempt (RATE_LIMIT_EXEMPT_CIDRS), so set
#                           this only from the internet or against a crm-api started with
#                           RATE_LIMIT_EXEMPT_CIDRS=none
#
# Each check prints PASS, FAIL or SKIP; the exit code is the number of failures. It sends
# a handful of failed sign-ins for random addresses at example.test, which lock only those
# made-up addresses.

set -uo pipefail

base="${1:-http://127.0.0.1:56080}"
base="${base%/}"
anon="${ANON_KEY:-}"
failures=0
tag="$(date +%s)-$RANDOM"

pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; failures=$((failures + 1)); }
skip() { printf 'SKIP  %s\n' "$1"; }

# status code, then the response headers in $headers_file and the body in $body_file
headers_file="$(mktemp)"
body_file="$(mktemp)"
trap 'rm -f "$headers_file" "$body_file"' EXIT

request() {
  curl -s -o "$body_file" -D "$headers_file" -w '%{http_code}' --max-time 20 "$@"
}

sign_in() {
  local email="$1" password="$2"
  shift 2
  request -X POST "$base/auth/v1/token?grant_type=password" \
    -H 'content-type: application/json' ${anon:+-H "apikey: $anon"} "$@" \
    --data "{\"email\":\"$email\",\"password\":\"$password\"}"
}

header() { grep -i "^$1:" "$headers_file" | head -1 | cut -d: -f2- | tr -d '\r ' ; }

echo "Security probe: $base"

# 1. Per-account lockout: never exempt, and the same for an unknown email as a real one.
email="probe-$tag@example.test"
codes=()
for _ in 1 2 3 4 5 6; do
  # A different made-up client address each time: the account count must not care.
  codes+=("$(sign_in "$email" "wrong-password-$RANDOM" -H "x-forwarded-for: 198.51.100.$((RANDOM % 250 + 1))")")
done
if [[ "${codes[*]:0:4}" == "400 400 400 400" && "${codes[4]}" == 429 && "${codes[5]}" == 429 ]]; then
  if [[ -n "$(header retry-after)" ]]; then
    pass "account locks on the 5th failure, whatever address is claimed (Retry-After $(header retry-after) s)"
  else
    fail "account locked but no Retry-After header"
  fi
else
  fail "account lockout: got ${codes[*]}, want 400 x4 then 429 429"
fi

# 2. Per-address limit with rotating forged X-Forwarded-For.
if [[ "${PROBE_EXPECT_IP_LIMIT:-0}" == 1 ]]; then
  limited=0
  for i in $(seq 1 14); do
    code="$(sign_in "flood-$tag-$i@example.test" "wrong-password-1" -H "x-forwarded-for: 203.0.113.$i")"
    [[ "$code" == 429 ]] && { limited=$i; break; }
  done
  if (( limited > 0 && limited <= 11 )); then
    pass "address limit holds against forged X-Forwarded-For (429 at request $limited)"
  else
    fail "address limit: no 429 within 11 sign-ins with forged X-Forwarded-For"
  fi
else
  skip "address limit (set PROBE_EXPECT_IP_LIMIT=1 from outside the server network)"
fi

# 3. Oversized sign-in body.
big="$(head -c 100000 /dev/zero | tr '\0' 'a')"
code="$(request -X POST "$base/auth/v1/token?grant_type=password" -H 'content-type: application/json' \
  --data "{\"email\":\"x@example.test\",\"password\":\"$big\"}")"
if [[ "$code" == 413 ]]; then pass "100 KB sign-in body refused (413)"; else fail "100 KB sign-in body: got $code, want 413"; fi

# 4. Forged tokens.
none_token="$(printf '{"alg":"none","typ":"JWT"}' | base64 -w0 | tr '+/' '-_' | tr -d '=').$(printf '{"sub":"00000000-0000-0000-0000-000000000001","role":"service_role","exp":4102444800}' | base64 -w0 | tr '+/' '-_' | tr -d '=')."
for token in "$none_token" "not.a.token" "eyJhbGciOiJFUzI1NiJ9.e30.AAAA"; do
  code="$(request "$base/auth/v1/user" -H "authorization: Bearer $token" ${anon:+-H "apikey: $anon"})"
  if [[ "$code" == 401 || "$code" == 403 ]]; then pass "forged token refused by /auth/v1/user ($code)"; else fail "forged token on /auth/v1/user: got $code"; fi
done
if [[ -n "$anon" ]]; then
  code="$(request -X POST "$base/rest/v1/rpc/get_my_followup_reminders" -H 'content-type: application/json' \
    -H "apikey: $anon" -H "authorization: Bearer $none_token" --data '{}')"
  if [[ "$code" == 401 ]]; then pass "alg:none service token refused by /rest/v1 (401)"; else fail "alg:none token on /rest/v1: got $code"; fi
else
  skip "/rest/v1 forged token (ANON_KEY not set)"
fi

# 5. Protected functions without a token.
for fn in send-message send-email presign-upload presign-download tenant-user-invite integration-test \
  support-session-request credit-consume mobile-link-create ai-image-generate; do
  code="$(request -X POST "$base/functions/v1/$fn" -H 'content-type: application/json' --data '{}')"
  if [[ "$code" == 401 ]]; then pass "$fn needs a token (401)"; else fail "$fn without a token: got $code"; fi
done
code="$(request -X POST "$base/functions/v1/does-not-exist-$tag" --data '{}')"
if [[ "$code" == 404 ]]; then pass "unknown function is 404"; else fail "unknown function: got $code"; fi

# 6. Metrics are not public behind the production Caddyfile (the local one exposes them).
code="$(request "$base/metrics")"
if [[ "$base" == http://127.0.0.1* || "$base" == http://localhost* ]]; then
  skip "/metrics privacy (local Caddyfile exposes it on purpose)"
elif [[ "$code" == 404 ]]; then
  pass "/metrics is not public"
else
  fail "/metrics answered $code from outside"
fi

# 7. Refresh-token replay ends the session.
if [[ -n "${PROBE_EMAIL:-}" && -n "${PROBE_PASSWORD:-}" ]]; then
  code="$(sign_in "$PROBE_EMAIL" "$PROBE_PASSWORD")"
  if [[ "$code" == 200 ]]; then
    old_refresh="$(sed -n 's/.*"refresh_token":"\([^"]*\)".*/\1/p' "$body_file")"
    refresh() {
      request -X POST "$base/auth/v1/token?grant_type=refresh_token" -H 'content-type: application/json' \
        ${anon:+-H "apikey: $anon"} --data "{\"refresh_token\":\"$1\"}"
    }
    refresh "$old_refresh" >/dev/null
    new_refresh="$(sed -n 's/.*"refresh_token":"\([^"]*\)".*/\1/p' "$body_file")"
    echo "      waiting 12 s for the refresh reuse window to pass"
    sleep 12
    replay="$(refresh "$old_refresh")"
    after="$(refresh "$new_refresh")"
    if [[ "$replay" != 200 && "$after" != 200 ]]; then
      pass "reused refresh token rejected and the whole session revoked ($replay, $after)"
    else
      fail "refresh replay: reuse got $replay, the newer token got $after (want both refused)"
    fi
  else
    fail "probe account sign-in failed ($code)"
  fi
else
  skip "refresh replay (set PROBE_EMAIL and PROBE_PASSWORD for a throwaway account)"
fi

# 8. Web security headers.
code="$(request "$base/login")"
if [[ "$code" == 000 || "$code" == 502 ]]; then
  skip "web headers (web app not reachable: $code)"
else
  for name in x-frame-options content-security-policy permissions-policy x-content-type-options; do
    if [[ -n "$(header "$name")" ]]; then pass "web sends $name"; else fail "web is missing $name"; fi
  done
  if [[ "$base" == https://* ]]; then
    if [[ -n "$(header strict-transport-security)" ]]; then pass "HSTS present"; else fail "HSTS missing"; fi
  fi
fi

echo
if (( failures == 0 )); then echo "All checks passed."; else echo "$failures check(s) failed."; fi
exit "$failures"
