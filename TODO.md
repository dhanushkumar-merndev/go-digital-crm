# TODO: Rust backend on VPS (branch `vps-self-hosted`)

Updated 2026-11-25. Everything not listed here is built and checked. The client summary
is `~/Downloads/GDM-CRM-Progress-Report.pdf`; capacity numbers are in
`stress-results/2026-11-18-capacity.md`.

## Needs something from the owner

- [ ] **Spare phone number** for the personal WhatsApp QR scan (link, send, receive,
      reconnect on a real phone). About 15 minutes once the number is available.
- [ ] **Go-live inputs**: servers (Contabo main server; the size comes from the capacity
      report, 8 vCPU / 16–32 GB recommended), real provider keys in `prod.env`, the domain
      and DNS access, and a production backup bucket plus `BACKUP_ENCRYPTION_KEY`.
- [ ] **When to commit and push.** `024bc94` is committed locally (not pushed); the
      2026-11-20 voice update below is not committed yet.
- [ ] **`VOICE_SECRETS_KEY`** in `prod.env` (`openssl rand -base64 32`) if provider keys
      should be saved from Super Admin → Calling → Providers instead of `prod.env`.

## Voice update of 2026-11-20 (done locally, owner to click through)

New voice-server code copied in from `agents-code` and wired to the CRM:

- Auto call → AI script: voice picker with phone-quality samples, AI model and knowledge
  base per script (sent in the call brief; checked by migration `202611200002`).
- Calling → Calls: caller stars and abusive flag, call detail sheet (transcript, recording,
  copy recording link), recording-link lifetime setting. `/voice/share/recordings/*` is
  public through Caddy (signed links only).
- Lead detail and Customer 360 → Calls: the number's AI/IVR/staff calls with stars and an
  abusive-caller warning (voice `GET /v1/calls?phone=`, added in our copy).
- Calling → Knowledge: create, upload, website import with progress, AI clean-up,
  business details, delete.
- Calling → AI agents: voice, charged amount, AI edits.
- Super Admin → Calling → Providers: keys (masked, replace, remove, test), model on/off
  and defaults, rates, cost-of-a-call estimate.
- Auto call → AI call campaigns (voice contacts/campaigns merged into the CRM): pick leads
  by branch, stage, temperature, source, dates; HOT first; DORMANT never; pause, resume,
  cancel. Migrations `202611200003`-`0005`; DB test
  `backend/crates/functions/tests/auto_call_campaigns.rs` (set
  `CAMPAIGN_TEST_DATABASE_URL`).
- Fixed on the way: `PROVIDER_MODE: live` in `compose.prod.yml` (voice server would not
  start), voice image without its ONNX models, no image build workflow
  (`.github/workflows/images.yml`), the AI script voice never reaching the voice server,
  web image calling flag default `true` instead of `on`.

## Login and API security of 2026-11-21 (done locally)

Migration `202611210002_auth_hardening.sql` (applied to the local and stress databases).
`infra/scripts/security-probe.sh` checks a running stack; run it against staging and, after
go-live, from outside the server (`PROBE_EXPECT_IP_LIMIT=1`).

- Client address: X-Forwarded-For is believed only from our own proxies and read from the
  right, so a made-up value cannot reset a limit (`platform::net`).
- Shared limits in Postgres across every crm-api copy, refusing when the counter cannot be
  read: sign-in 10/min and 100/h per address, refresh 120/min, email links 20/min, MFA
  10/min, password reset 5/h per address and 3/h per email (same reply either way).
- Account lockout: 5 wrong passwords in 15 min lock the email for 15 min, then 1 h, then
  24 h; unknown emails lock the same way. Lock email to the account; audit rows
  `security.login_failed` / `login_locked` / `mfa_failed` / `mfa_locked`; admin unlock
  `unlock_user_login` (permission `user.manage`).
- MFA: 5 wrong codes discard the challenge, 10 in an hour lock MFA for 30 min, a used code
  is refused.
- Passwords: at least 10 characters, not the email, not one of 9,100 breached passwords;
  bcrypt cost 12 (older hashes upgraded at sign-in). A password change or reset signs out
  every other session; an MFA reset signs out all of them.
- Per-user limits: database calls 20/s (bursts of 60; `GATEWAY_USER_RATE_PER_SECOND`,
  raised in the stress stack because crm-load shares 12 accounts); send-message, send-email, presign,
  AI generation, integration and provider tests, mobile link create and exchange.
- Edge: Caddy slow-client timeouts, 32 KB headers, 64 KB sign-in bodies; web pages refuse
  framing (except `/embed/`), plus nosniff, Permissions-Policy and COOP.
- Fixed alongside: the Dockerfiles' empty `CARGO_BUILD_JOBS` default broke a plain
  `docker compose build`.
- Users page (Client Admin, System Administrator): edit a user → **Clear sign-in lock**,
  with a confirm step (`unlock_user_login`, audited). Checked live: locked after 5 tries,
  cleared, signs in again; a non-admin gets PERMISSION_DENIED.
- Servers stay on **one VPS** for now (owner decision 2026-11-25). How to split into separate
  services later (voice server, workers, database, web, crm-api by path) is in
  `docs/deploy.md`; the voice-server-on-its-own-server option is not built yet.
- CPU steal alert (`CpuStealHigh`, over 10% for 15 min) and a steal line on the Grafana CPU
  panel, for the day-one shared-CPU check in the Contabo server recommendation.
- Fixed 2026-11-25: clicking quickly through the sidebar could show "Access check is
  temporarily unavailable" or "could not be loaded". The web server's access check
  (`get_workspace_bootstrap`, run on every page load and sidebar-link prefetch) shared the
  per-user limit of 20 calls a second with the page's data calls. It now has its own
  allowance (100 a second, bursts of 400); data calls keep 20 a second. The web server also
  reuses one access-check answer per login token for 5 seconds
  (`src/lib/auth/access-check-cache.ts`): database calls per page view 64 → 11. Role
  navigation e2e 25/25 after the fix.
- Web pages enforce a Content-Security-Policy (2026-11-25): `src/proxy.ts` makes a fresh
  nonce per request (`src/lib/security/content-security-policy.ts`), Next.js stamps it on
  its scripts and the root layout on the pre-paint script, so an injected script cannot
  run. Every page now renders per request (login included). The role-navigation e2e fails
  on any CSP violation or page error.

## Left to run (no owner input needed)

- [x] **Voice + CRM together** (2026-11-20, `stress-results/2026-11-20-crm-plus-voice/`):
      800 busy users on 8x32 with 100 and then 200 calls: CRM 0 errors, read p95 477 ms;
      calls reply p95 1.40 s with no stutter. `stress.sh` now re-applies DB passwords after
      a restore (the env file in /run/user is lost on reboot).
- [x] **Database CPU fixes** (2026-11-21, `stress-results/2026-11-21-db-cpu-fixes.md`):
      migration `202611210001`; 800 users on 8x32: DB 5.1 → 4.2 cores, write p95 29 → 13 ms,
      0 errors; prod Postgres gets `jit=off` and `random_page_cost=1.1`. Not committed yet.
- [x] **Edit history for leads and Customer 360** (2026-11-25, migration `202611250002`):
      Telecaller and Sales Consultant already edit lead and customer details; every change
      is now kept as who / when / field / old → new (triggers on leads, requirements,
      company, customer, contacts, addresses, vehicles, custom fields). New "Edit history"
      tab on lead detail and Customer 360, readable only by someone who can see the record.
      Tested in `qa_checklist.rs` and in the browser as the Sales Consultant.
- [x] A "not found" answer (SQLSTATE P0002, e.g. `LEAD_NOT_FOUND`) now returns HTTP 404
      instead of 500, so the web app stops retrying it and monitoring stops counting it as
      a server fault.
- [x] Tenant purge works again (`202611250003_tenant_purge_order.sql`). The 38 missing
      tables are listed and all 155 are deleted children-first; links that may be empty are
      cleared first, which breaks the cycles (leads <-> calls, auto IVR flows <-> versions).
      `tenant_purge.rs` checks the order against the live foreign keys on every run, and with
      `QA_PURGE_TEST=1` purges the whole demo dealership (22,508 leads, about 4 minutes) and
      runs the final anonymise step, then rolls back.
- [x] WhatsApp delays panel on System Health (`get_whatsapp_latency`, migration
      `202611250004`): customer -> CRM (Meta's side), our saving time, CRM -> customer
      delivered, and personal WhatsApp, from stored timestamps only. Numbers become
      meaningful once live traffic flows.
- [ ] Remove the throwaway test objects from the `gdm-dev` bucket (the report CSV and the
      test recording) after any further checks.

## Go-live steps (once the inputs above arrive)

1. `terraform apply` for the main server; run `deploy.sh --init-db` on staging and rehearse
   with a production dump (TOTP login, password login, connector secrets decrypt).
2. Ship a mobile build pointing at the new address.
3. Outside calling hours: freeze writes on hosted, take the final dump, restore it.
4. Re-register webhook and callback URLs with Meta, Plivo, the portals and Google.
5. Switch DNS; watch logs, jobs, calls and the Grafana capacity dashboard.
6. Keep hosted `main` untouched for two weeks as the rollback, then retire it.
7. After go-live, real checks on the server: one AI call, one click-to-call, one incoming
   IVR call, the Android incoming-call screen on a real phone, outside port scan (only 80
   and 443 open), kill-each-service test, recovery drill from backup.

## Known issues found during testing (not blockers)

- Round-robin `teams` lock: fixed by migration `202611200001` (`FOR NO KEY UPDATE`),
  applied locally; 0 errors in the 2026-11-20 combined run.
- In the production snapshot the 4 royal telecallers are `ACCOUNT_LOCKED` (data in the
  hosted database, to unlock from Users → Clear sign-in lock after go-live if still wanted).
- Telecallers have no `appointment.view`/`appointment.create`: by design (owner confirmed
  2026-11-25). Appointments are booked by the Sales Consultant; the Telecaller sidebar has
  no Appointments page and the lead menu hides "Schedule appointment" for them.
- `get_lead_workspace_page_v2` on large scopes: migration `202611250001` counts same-mobile
  leads for the page's groups only and groups phones in byte order; 24-34% faster with
  byte-identical output (17k-lead telecaller 88 -> 65 ms). Still grows with scope size,
  because the KPI tiles count every lead in scope.
