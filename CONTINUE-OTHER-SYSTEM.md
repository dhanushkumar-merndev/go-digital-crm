# Continue on another system

Handoff written 2026-12-07 on branch `vps-self-hosted`. Read this first, then AGENTS.md, which
is the contract for every change.

## 1. Where things stand

Work goes role by role. Each role gets the same pass: research the role's PRD section in
AGENTS.md §54, plan, build backend and web, test in the browser, then document it.

| #   | Role                                  | Full spec pass | Notes                                                                               |
| --- | ------------------------------------- | -------------- | ----------------------------------------------------------------------------------- |
| 1   | Telecaller                            | Done           | Owner confirmed                                                                     |
| 2   | Sales Consultant                      | Almost done    | Owner called it close                                                               |
| 3   | Super Admin                           | Done           | `docs/super-admin/README.md`, migrations `202612070001`–`0012`                      |
| 4   | Client Admin                          | Done           | `docs/client-admin/README.md`, migrations `202612070013`–`0021`, visual rework done |
| 5   | System Administrator                  | **Next**       | Users, Roles, Audit and Reports already share the Client Admin pages                |
| 6   | Business Owner                        | Pending        | §54.9                                                                               |
| 7   | GM Sales                              | Pending        | §54.5                                                                               |
| 8   | Sales Manager (`showroom_manager`)    | Pending        | §54.4                                                                               |
| 9   | Team Manager                          | Pending        | §54.3                                                                               |
| 10  | Operations desks (7)                  | Pending        | §54.7: Inventory, Finance, Insurance, RTO, Exchange, Delivery, Customer Care        |
| 11  | Digital Marketing                     | Pending        | §54.7 §46–51                                                                        |
| 12  | Mobile (Telecaller, Sales Consultant) | Pending        | Re-check against the Rust backend                                                   |

Every pending role passed the October 2026 UI audit (`docs/qa/2026-10-22-ui-audit/`), where each
page rendered and KPIs were fixed. That audit ran on the old Supabase backend. Since then the
branch moved to the Rust backend, so each pending role still needs the full spec pass.

## 2. What to do next: System Administrator (§54.8)

1. **Research.** Compare `src/config/navigation/index.ts` (the System Administrator group) and the
   `system-administrator` branch of `src/app/[role]/[[...slug]]/page.tsx` with §54.8. List each
   page's missing KPIs, filters, actions and RPCs.
2. **Already shared with Client Admin:**
   - Users, Roles & Permissions, Audit Logs and Reports (admin report kinds);
   - the scope ceiling (`can_administer_tenant_user`);
   - the visual components in `src/components/shared/meter.tsx`.
3. **Likely gaps to verify:**
   - Master Data (categories, archive instead of delete);
   - Automation Rules (WHEN/IF/THEN builder, run history, loop guard);
   - Templates (variables, preview);
   - Alerts & Notifications (severity, cooldown);
   - System Health (tenant-level: jobs, integrations, last backup);
   - Backup & Data Management (export requests with reason and short-lived links);
   - Security (MFA compliance, sessions, lock/unlock, password policy);
   - Branches & Access matrix.
4. **Build, test and document** the same way as Client Admin. Write the result to
   `docs/system-administrator/README.md`, add a contract test in `tests/api/`, and link the doc
   from AGENTS.md §24.7.

After that, the order is: Business Owner, GM Sales, Sales Manager, Team Manager, operations
desks, Digital Marketing, then mobile.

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

## 4. Setting up the other machine

Files that are **not in git** must be copied by hand, over a private channel, never through git
or chat:

- `infra/compose/local.env`: local secrets. Start from `local.env.example`, or copy the real
  file. **It holds the production encryption key, so treat it as secret.**
- `backend/db/.local/local-before-prod-reset-2026-12-04.dump`: the demo data (five demo orgs)
  used by the role switcher.
- `.env`, if the hosted keys are needed.

Then:

```sh
git fetch && git checkout vps-self-hosted && git pull
npm install
# Start the local stack (Postgres, crm-api, crm-worker, Caddy, Mailpit, fakes):
infra/scripts/build-images.sh crm-api crm-worker      # Rust builds are heavy; see below
docker compose -f infra/compose/compose.local.yml --env-file infra/compose/local.env up -d
# Restore demo data (optional): stop api/worker/whatsapp/voice, drop and create `postgres`
# from template1, pg_restore the dump, then:
infra/scripts/db-migrate.sh                            # applies 202612070001-0021 and anything newer
npm run dev:local                                      # web on http://localhost:3200
```

- Log in with the demo role switcher on http://localhost:3200. It needs the dev server and the
  local service-role key; `dev-local.sh` exports it.
- Mail (invites, password reset) shows up in Mailpit at http://127.0.0.1:56025.
- Some fakes (fake-plivo, fake-brevo, fake-meta) crash-loop without tokens. Start them with
  throwaway tokens, then run `infra/scripts/local-live-calls.sh off`.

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
