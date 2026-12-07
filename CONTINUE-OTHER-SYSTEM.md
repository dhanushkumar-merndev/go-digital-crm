# Continue on another system

Handoff written 2026-12-07 on branch `vps-self-hosted`. Read this first, then AGENTS.md, which
is the contract for every change.

## 1. Where things stand

**Owner decision (2026-12-07, end of session): start again from Super Admin.** For each role,
build every feature that role could need (the AGENTS.md §54 PRD plus what a real operator would
expect), and make the upper-level roles **visual first**: score rings, coloured status bars,
progress meters and charts lead, numbers support, and every visual opens the list behind it.
Order: Super Admin, Business Owner, Client Admin, GM Sales and the other upper-level roles, then
System Administrator, then the rest.

**Open question for the owner:** approve a feature list per Super Admin page before building, or
build page by page and show screenshots? Ask before starting.

| #   | Role                                  | State                                                                |
| --- | ------------------------------------- | -------------------------------------------------------------------- |
| 1   | Telecaller                            | Done (owner confirmed)                                               |
| 2   | Sales Consultant                      | Almost done                                                          |
| 3   | Super Admin                           | Works end to end; **visual and feature pass restarting** (see below) |
| 4   | Client Admin                          | Works end to end, visual pass done; `docs/client-admin/README.md`    |
| 5   | System Administrator                  | Partly reworked (see below)                                          |
| 6   | Business Owner                        | Pending full pass (§54.9)                                            |
| 7   | GM Sales                              | Pending (§54.5)                                                      |
| 8   | Sales Manager (`showroom_manager`)    | Pending (§54.4)                                                      |
| 9   | Team Manager                          | Pending (§54.3)                                                      |
| 10  | Operations desks (7)                  | Pending (§54.7)                                                      |
| 11  | Digital Marketing                     | Pending (§54.7 §46–51)                                               |
| 12  | Mobile (Telecaller, Sales Consultant) | Re-check against the Rust backend                                    |

Every pending role passed the October 2026 UI audit (`docs/qa/2026-10-22-ui-audit/`) on the old
Supabase backend.

## 2. Work in progress at handoff

**Super Admin visual pass, started. Review it before keeping it.**

- **Credits & Usage** (`platform-ai-usage-workspace.tsx`):
  - a wallet card replaces the 5 tiles;
  - the usage line has a single series;
  - feature names are readable;
  - each dealership's balance shows as a bar.
  - Migration `202612070023` fixes a bug: allocations were listed as "usage by feature".
- **Dealerships** (`dealership-workspace.tsx`): one clickable status bar replaces the 5 tiles.
- **Dashboard** (`platform-dashboard.tsx`): a "Platform at a glance" card (score ring, meters,
  status bar) next to Requires attention, then 6 small tiles, then charts. **It compiles but has
  not been looked at in a browser yet.**

**System Administrator (§54.8).** Migration `202612070022` adds `get_tenant_security_overview`,
`get_tenant_system_health_extras` and `get_tenant_backup_status`.

- **Security** (`tenant-security-panel.tsx`): MFA compliance, locked accounts, failed sign-ins
  over 14 days, an accounts list with unlock, password reset, MFA reset and sign-out. Checked in
  the browser; the actions have not been clicked yet.
- **System Health** (`tenant-health-panel.tsx`): health score, background work over 14 days,
  errors by service, storage and last backup. Compiles; not yet seen in a browser.
- **Backup & Data** (`tenant-backup-card.tsx`): backup health and the last 10 runs. Compiles;
  not yet seen in a browser.
- **Still to do:** a technical dashboard (it still shows leads and bookings), docs and a
  contract test.

**Seed scripts.** They now accept the local stack (`scripts/demo-seed-target.mjs`,
`DEMO_ALLOW_LOCAL_SEED=true`). They have not yet been run end to end.

**Shared visual pieces.** `src/components/shared/meter.tsx` has `Meter`, `SegmentBar`,
`ScoreRing` and `healthTone`. A Progress bar inside a flex row needs a `min-w-0 flex-1` wrapper.

## 3. Open questions for the owner

- **Dev bucket CORS.** Tigris bucket `gdm-dev` has no CORS rule for `http://localhost:3200`, so
  browser uploads fail locally (onboarding documents, custom files). The owner adds it; agents
  must not change it without a go-ahead.
- **Leftover local test data.** These were left in the local database and should be deleted
  only when the owner says so:
  - tenant "Flow Test Motors 832471", owner `owner832471@flowtest.invalid`;
  - disabled Super Admin `second.admin@flowtest.invalid`;
  - "Rust Invite Test" and "Changed Name" users in the demo org.
- **Super Admin known gaps:**
  - A Super Admin cannot open tenant Client Admin screens inside a support session, because the
    tenant RPCs read the org from the caller's profile.
  - Module entitlements are enforced in the UI and routes, not in RLS.
  - A support request emails every approver.
  - Platform provider credentials cannot be edited from the UI.
  - Platform reports are built on request, not as worker jobs.

## 4. Setting up the other machine (e.g. Ryzen 5 5500, 16 GB)

**The repo is public. Never commit a database dump, `local.env` or `.env`.** A dump holds
password hashes and connector secrets encrypted with the production key.

Copy over a private channel (USB drive, `scp`, private cloud folder), never git or chat:

- `infra/compose/local.env`: the local secrets. **It holds the production encryption key.**
  Starting from `local.env.example` also works, but then connector secrets in a restored dump
  will not decrypt.
- Optional: `backend/db/.local/local-before-prod-reset-2026-12-04.dump` (38 MB). This is the
  demo data this machine uses; see "Demo data" below.

```sh
git fetch && git checkout vps-self-hosted && git pull
npm install
# Rust images. With 16 GB RAM use 2-3 compile jobs or the machine freezes:
JOBS=3 infra/scripts/build-images.sh crm-api crm-worker crm-whatsapp voice-server
docker compose -f infra/compose/compose.local.yml --env-file infra/compose/local.env up -d
infra/scripts/db-migrate.sh            # migrations 202612070001-0023 and anything newer
npm run dev:local                      # web on http://localhost:3200
```

**Demo data, two routes:**

1. **Proven: restore the dump** copied from this machine.
   1. Stop crm-api, crm-worker, crm-whatsapp and voice-server.
   2. Drop and recreate database `postgres` from `template1`.
   3. Run `pg_restore` into it.
   4. Run `infra/scripts/db-migrate.sh`.
   5. Start the services again.
2. **From git: seed scripts.** They were written for the old hosted project; on 2026-12-07 their
   safety check learned to accept the local stack. They have **not yet been run end to end
   against Rust**, so expect to fix a thing or two. Add to `.env`:

   ```
   SUPABASE_URL=http://localhost:56080
   SUPABASE_SERVICE_ROLE_KEY=<SERVICE_ROLE_KEY from infra/compose/local.env>
   DEMO_TEST_PASSWORD=<any 16+ character password>
   DEMO_ALLOW_LOCAL_SEED=true
   ```

   Then run `node scripts/seed-demo-organizations.mjs --apply`. It builds five dealerships (demo,
   sapphire, pioneer, royal suspended, metro under review) and a platform Super Admin. Logins
   follow `<role-key>@<org>.demo.go-digital.invalid`.

**Other notes:**

- Log in with the demo role switcher on http://localhost:3200. It needs the dev server and the
  local service-role key; `dev-local.sh` exports it.
- Mail (invites, password reset) shows up in Mailpit at http://127.0.0.1:56025.
- Some fakes (fake-plivo, fake-brevo, fake-meta) crash-loop without tokens. Start them with
  throwaway tokens, then run `infra/scripts/local-live-calls.sh off`.
- If a firewall blocks Docker from reaching port 3200, open http://localhost:3200 directly
  rather than :56080.

## 5. Rules that bite

- **Touch nothing real.** No real emails, calls, WhatsApp, provider jobs or production database
  writes. Test for free, then undo the test data and sessions afterwards.
- **Changing an existing plpgsql function:** patch it from its live `pg_get_functiondef`, in a
  new migration file. Never re-emit an older body, because that silently reverts later work.
- **Migration files are checksummed.** If a recorded file changes, `db-migrate.sh` reports it
  and does not re-run it. Write a new file instead.
- **Conflicts raise `PT409` (HTTP 409), never `40001`.** `40001` is retried until a 125 s timeout.
- **Built-in role presets are immutable** (enforced by a trigger). Clone one to change it.
- **Rust builds can freeze the machine.** Always use `nice` with `-j 4`, and
  `CARGO_PROFILE_DEV_DEBUG=0` for tests. Keep an eye on `target/` (it reached 80 GB once).
- **`tests/api` can't import files that use `@/` aliases.** Use source-text checks there. Only
  API and backend tests; no UI test frameworks (AGENTS.md §40).
- **`useDebouncedValue` needs a primitive.** Debounce a JSON string, not an object.
- **New worker settings must be added to `compose.prod.yml`.** crm-worker has a fixed env list
  there, so a setting that isn't listed is silently missing on servers.
- **Gates before calling work done:**
  `npm run format:check && npm run lint && npx tsc --noEmit && npm run test:api`, plus
  `cargo test -j 4 -p functions` for Rust changes. At this handoff they all pass: 559 API tests,
  0 lint errors.

## 6. Where to look

- **Role pages:** `src/app/[role]/[[...slug]]/page.tsx` (routing),
  `src/config/navigation/index.ts` (sidebars), `src/features/<area>/` (workspaces and `*-api.ts`).
- **Backend:**
  - `backend/db/schema.sql`: the whole schema;
  - `backend/db/migrations/`: later changes;
  - `backend/crates/functions/src/`: `/functions/v1` handlers, including `super_admin.rs`,
    `platform_admins.rs`, `platform_health.rs` and `tenant_user_access.rs`;
  - `backend/crates/crm-worker/src/tasks/`: background jobs.
- **Role docs:** `docs/super-admin/README.md`, `docs/client-admin/README.md`.
- **Super Admin plan (for reference):** phases and decisions are summarised in
  `docs/super-admin/README.md`.
