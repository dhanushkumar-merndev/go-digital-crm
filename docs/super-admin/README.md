# Super Admin

The Super Admin runs the Go Digital Marketing platform, not a dealership. The role creates and
approves dealerships, sets what each one may use, funds their Credits, helps them through
consented support sessions, and watches health, security, audit and retention across all of
them. This document describes every Super Admin page, the backend behind each one, the full
tenant lifecycle and how to test it locally.

Spec: AGENTS.md §54.10 (page PRD), §24.9 and §24.10 (navigation), §31 (support sessions),
§20.1 (one Credits wallet), §30 (soft deletion and purge).

---

## 1. Security model

| Rule                                                                                                       | Where it is enforced                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every platform RPC needs the `super_admin` role with PLATFORM scope **and** a satisfied MFA policy (AAL2). | `app_private.require_platform_admin()` at the top of each `get_platform_*`, `set_platform_*` and similar RPC. Fails with `42501 PLATFORM_ADMIN_REQUIRED`.                                                                         |
| crm-api platform handlers check the same thing before any work.                                            | `is_super_admin_with_mfa` / `platform_admins::require_super_admin` in `backend/crates/functions`.                                                                                                                                 |
| Platform profiles, auth bans and invites are changed only by the service role.                             | `provision_platform_admin`, `platform_admin_set_active` and the owner-action RPCs refuse anything but `service_role`; the crm-api handler checks the Super Admin first and passes the actor id, and the RPC checks that id again. |
| No password, password hash, TOTP secret or provider secret is ever shown.                                  | Invites are one-time links sent by email; the Super Admin never sees them. Credentials are masked and only ever replaced.                                                                                                         |
| Every write is audited.                                                                                    | `audit_logs` with `metadata.platform = true`; tenant-affecting rows carry the tenant's `organization_id`, so they also show in that dealership's audit trail.                                                                     |
| Conflicts return HTTP 409.                                                                                 | `PT409`, never `40001` (crm-api retries 40001 until it times out).                                                                                                                                                                |
| No hidden impersonation.                                                                                   | A Super Admin works inside a tenant only through an accepted support session (section 5).                                                                                                                                         |

**Authenticator switch** (Platform Settings → General): `authenticator_code_enforced` turns the code on or
off for every role on the platform. Off since 2026-12-23 while clients test. Off means "satisfied"
everywhere; codes already set up and the 3-hour sign-in stay. Turning it on asks every admin, including
the Super Admin, on their next page.

Seat and scope rules: nobody can disable their own Super Admin account or the last active one
(`CANNOT_CHANGE_SELF`, `LAST_PLATFORM_ADMIN`). Adding a Super Admin requires typing
`ADD SUPER ADMIN` and giving a reason.

---

## 2. Tenant lifecycle

```mermaid
flowchart TD
  A[Super Admin: Create dealership] -->|tenant-provision| B(ONBOARDING)
  B --> C[Owner gets invite email]
  C --> D[Owner sets password, 10+ chars]
  D --> E[Owner enrols TOTP]
  E --> F[Onboarding stepper: company, address, contact, dealer, billing, documents]
  F -->|onboarding-submit| G(UNDER_REVIEW)
  G -->|Request changes| H(CHANGES_REQUIRED)
  H -->|Owner edits and resubmits| G
  G -->|Reject| R(REJECTED)
  R -->|Reopen| B
  G -->|Approve| I(ACTIVE)
  I -->|Owner creates Client Admin| J[Client Admin configures the CRM]
  I -->|Suspend| S(SUSPENDED)
  S -->|Reactivate| I
  I -->|Support session accepted| M(SUPPORT_MAINTENANCE)
  M -->|Ended or expired| I
  I -->|Soft delete approved| X(SOFT_DELETED)
  S -->|Soft delete approved| X
  X -->|Restore before purge| I
  X -->|Retention passed, no legal hold| P[Purged by crm-worker]
```

Tenant status values (`public.tenant_status`): `ONBOARDING`, `UNDER_REVIEW`,
`CHANGES_REQUIRED`, `ACTIVE`, `SUPPORT_MAINTENANCE`, `SUSPENDED`, `REJECTED`, `SOFT_DELETED`.
Every change writes `tenant_status_history` and an audit row.

What a user of the dealership sees in each state (`get_access_context`, `src/proxy.ts`):

| Tenant status                      | Business Owner                                             | Other users        |
| ---------------------------------- | ---------------------------------------------------------- | ------------------ |
| ONBOARDING, CHANGES_REQUIRED       | Onboarding stepper                                         | No-role screen     |
| UNDER_REVIEW                       | "Application under review" screen with the support contact | No-role screen     |
| ACTIVE                             | CRM                                                        | CRM                |
| SUPPORT_MAINTENANCE (session open) | Support control screen (`/access/support-control`)         | Maintenance screen |
| SUSPENDED, REJECTED, SOFT_DELETED  | Locked screen                                              | Locked screen      |

Every access screen has a Sign out button.

---

## 3. Pages

All pages are web only, shadcn/ui with Apache ECharts, server-paginated where they list
records, and each has loading, empty and retryable error states. Paths are under
`/super-admin/`.

### Dashboard (`dashboard`)

| Part               | Content                                                                                                                                                                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| KPIs (14)          | Total, active, under review and suspended dealerships; platform users; users active in 30 days; leads today; bookings this month; Credits consumed in 30 days; active integrations; provider errors; support sessions (with pending requests); security alerts; failed jobs in 24 h. Each links to its page. |
| Health strip       | Last backup and the job types that failed in 24 h.                                                                                                                                                                                                                                                           |
| Charts             | Dealership growth (new vs activated; 30 days as a line, 12 months as bars); dealership status donut; platform usage (leads vs background jobs, 30 days); onboarding activity (14 days).                                                                                                                      |
| Requires attention | Reviews waiting, changes requested, suspended or rejected tenants, pending support requests, dealerships low on Credits, failing integration connections, purges due within 7 days.                                                                                                                          |
| Backend            | `get_platform_dashboard` (cached by crm-api, schema 3), `get_platform_dashboard_health`.                                                                                                                                                                                                                     |

### Dealerships (`dealerships`, detail `dealerships/<id>`)

- List: one RPC (`get_platform_dealership_page`) with search, status, plan, state and
  created-date filters, sorting, 25/50/100 rows. Columns: organisation, tenant id, owner,
  email, branches, users, plan, modules, Credit balance, status, created, last activity.
- KPIs: total, active, onboarding, under review, suspended, soft deleted
  (`get_platform_dealership_kpis`).
- Row actions: open, edit platform details (`update_platform_dealership`), suspend or
  reactivate (`set_tenant_status`, reason required), soft delete (opens the retention
  request), request support access (opens the support dialog with the tenant chosen).
- Create dealership: organisation, owner, plan and modules, optional dealer details, through
  the `tenant-provision` function. It creates the owner and tenant first, then sends the
  invite after the transaction commits, and reports `invite_status: SENT | FAILED` from the
  real send result.
- Detail page: platform record, plan (assign with `assign_tenant_plan`), modules, Credit
  balance with a link to its ledger, seat limits, status history, connected integrations and
  lifecycle actions (`get_platform_dealership_detail`, `get_platform_dealership_admin_summary`).

### Onboarding Reviews (`onboarding-reviews`, detail `onboarding-reviews/<id>`)

- Tabs: pending, changes requested, approved, rejected.
- Columns: organisation, owner, submitted, GST, documents, missing items, reviewer, status.
- Detail: every submitted field and document (downloaded through `presign-download`).
- Decisions: approve, request changes, reject. Each needs a reason and goes through the
  `platform-onboarding-review` function, which also emails the owner.
- Required documents are configurable in Platform Settings
  (`platform_onboarding_document_types`). On a resubmission, documents already accepted stay
  accepted.
- Backend: `get_platform_onboarding_review_page`, `get_platform_onboarding_review_detail`.

### Business Owners (`business-owners`, detail `business-owners/<id>`)

- KPIs: total, active, MFA enabled, locked. Columns: owner, dealership, email, phone, MFA,
  last login, account status (active / invited / locked / disabled), tenant status.
- Actions: resend invite and send a password-reset email (`platform-owner-action`); lock and
  unlock (`platform_set_user_lock`, which ends sessions on lock and clears sign-in lockouts on
  unlock).
- Backend: `get_platform_business_owner_page`, `get_platform_business_owner_detail`.

### Plans & Features (`plans-features`)

Plans carry limits: users, branches, storage (GB), monthly Credits, integrations, reports,
support level and a description (`save_platform_subscription_plan`). Assigning a plan to a
dealership can copy its modules into that dealership's entitlements (`assign_tenant_plan`).

### Modules & Entitlements (`modules-entitlements`)

- Module catalog tab: turn a module on or off platform-wide (`set_platform_module_active`,
  behind a confirmation that says how many dealerships lose the module).
- Dealership entitlements tab (`?view=tenants`): dealership × module with plan default,
  30-day usage, override flag and who changed it (`get_platform_entitlement_page`). One
  switch per row (`set_tenant_module_entitlement`, optional end date and reason).
- Effect: a module that is off leaves the dealership's sidebar and its routes answer "not
  enabled" (`src/config/navigation/modules.ts`, `useDisabledModules`). Data is never touched.

### Credits & Usage (`credits-usage`, detail `credits-usage/<orgId>`)

One Credits wallet per dealership (1 Credit = ₹1; §20.1).

- Platform view: allocated, consumed and remaining across tenants, usage today, tenants low
  on Credits (threshold from Platform Settings), usage over time, usage by feature, top
  tenants (`get_platform_ai_usage_workspace`).
- Grant Credits: allocation or adjustment, amount, reason, reference and optional expiry, with
  a confirmation step showing the balance before and after (`grant_platform_credits`,
  idempotent per request id).
- Expiry: crm-worker runs `expire_platform_credits` every 10 minutes. It posts a reversal
  for the unspent part of an expired allocation, so the ledger stays append-only.
- Dealership detail: KPIs, usage chart, the full ledger with running balance, feature,
  source and reference (`get_platform_tenant_credit_detail`, `get_platform_ai_credit_ledger`),
  plus the per-dealership email and calling prices.

### Integrations & Providers (`integrations-providers`)

- **Providers tab**: one row per adapter (`connected_accounts.provider_key`) across every
  dealership: type, status (healthy / warning / failed / closed to new), dealerships,
  connections, failing connections, events today, failed events in 30 days and last error.
  Charts: processed vs failed events (14 days) and a provider health donut
  (`get_platform_provider_page`).
  - **Stop new / Allow new** (`set_platform_provider_new_connections`, reason required): a
    `BEFORE INSERT` trigger on `connected_accounts` refuses new connections to a stopped
    provider with `PROVIDER_NEW_CONNECTIONS_DISABLED`, whichever save path is used.
    Existing connections keep working.
  - **Failed provider events**: keyset-paginated list of webhook and sync events that ran out
    of retries, filterable by provider (`get_platform_provider_errors`). **Retry** puts one
    back in the queue with a fresh attempt budget (`retry_platform_provider_event`, audited
    to the dealership).
- **Dealership connections tab** (`?view=connections`): every tenant connection with status,
  scope, last test and last sync (`get_platform_integration_workspace`).
- Platform credentials (Brevo, Groq, Sarvam, Plivo, Meta app) live in server configuration.
  They are not editable from the page and never returned by it.

### Support Sessions (`support-sessions`, detail `support-sessions/<id>`)

See section 5. The list shows every request and session by status. The request dialog picks
the dealership, purpose, the parts to open and duration (at most the Platform Settings maximum,
never over 60 minutes). Every approver of that dealership (the Business Owner and any Client
Admin allowed to approve) is emailed, and any one of them can accept or decline. The
detail page shows the timeline, every action taken in the session with before and after
values, and the termination reason (`get_support_session_detail`).

### Support Tickets (`support-tickets`, one ticket `?ticket=<id>`)

Every message a dealership wrote to us, answered in the same place.

- **Dealership side:** "Help & support" at the bottom of every sidebar (`features/support/help-sheet.tsx`). The same
  panel opens from the joining form, the "Application under review" screen and the locked screen, so an owner who is not
  approved yet, or is suspended, can still write. Nobody else can write while their CRM is closed.
- **Who sees what:** a person sees their own tickets. The Business Owner and all-branches Client Admin and System
  Administrator see all of their dealership's. No other dealership sees anything.
- **Status:** New (never answered), Needs an answer (they wrote last), Answered (we wrote last), Solved. A new message on a
  solved ticket opens it again. Urgent ones come first, then the longest wait.
- **Who is told:** a new ticket goes to every Super Admin's bell and, unless switched off in My Alerts, email. Several
  messages before we answer are told once. Our answer goes to the person's bell and email.
- **Private note:** only Super Admins see it; the database never sends it to the dealership. The dealership sees
  "Go Digital support", not the name of who answered.
- At most 10 new tickets a person a day. No files yet. The page they were on is kept, never its search text.
- Backend: `202612300001_support_tickets.sql`. Test: `npm run test:support-tickets:sql`.

### Platform Health (`platform-health`)

Two sources:

1. **Prometheus**, through crm-api's `platform-health` function, which runs fixed queries only;
   the browser never sends PromQL. It returns process state per service (crm-api, crm-worker,
   crm-whatsapp, voice-server, caddy, postgres exporter, loki), request rate, 5xx rate, p95
   latency, realtime sockets, DB pool, hourly requests vs errors and jobs succeeded vs failed
   (24 h), 5xx by surface, failed provider calls by provider, and firing alerts (Watchdog
   excluded). If `PROMETHEUS_URL` is unset or Prometheus does not answer within 4 s, the
   response is `available: false` and the page says live metrics are unavailable.
2. **Postgres** (`get_platform_health_signals`, `get_platform_health_workspace`): job queue
   (ready, scheduled, running, oldest waiting, succeeded and failed in 24 h, failing task
   types with the last error), DB connections against `max_connections`, DB size, longest
   running query, stored files and bytes, last backup, integration failures and recorded
   errors by service.

KPIs: API, Database, Realtime, Storage, Failed jobs, Integrations, Error rate, Queue backlog,
Incidents. The services table covers the twelve services in the spec, each from the signals
that actually exist for it; a service with no signal says so.

### Users & Access (`users-access`)

- Super Admins tab: platform administrators with MFA, last login, status and creator
  (`get_platform_admin_page`). Add a Super Admin with `platform-admin-create`: invite email,
  typed confirmation, reason. The new admin must enrol TOTP at first sign-in. Disable, enable
  and send a reset link with `platform-admin-action`.
- Dealership users tab: read-only directory across tenants
  (`get_platform_user_access_workspace`).

### Security (`security`)

KPIs: platform admins, privileged MFA compliance, failed sign-ins and MFA failures in 24 h,
accounts locked now, suspicious sessions (repeated failures from several IPs), active alerts.
Daily chart, plus a keyset-paginated event list with action, risk and date filters
(`get_platform_security_page`) over `audit_logs` `security.*` rows, `auth.login_failures` and
`auth.login_lockouts`.

### Audit Logs (`audit-logs`, detail `audit-logs/<id>`)

Keyset pagination on `(created_at, id)` across every tenant and platform action. Filters:
dealership, scope (platform / dealership / all), action, resource, actor, date range; 25, 50
or 100 rows (`get_platform_audit_page`). The detail page shows metadata, before and after
values, and a link to the support session when the action happened inside one
(`get_platform_audit_event`).

### Data Retention & Deletion (`data-retention`, detail `data-retention/<id>`)

Soft delete requests, approval, legal hold, retention extension, restore, and re-queueing a
failed purge (`request_tenant_deletion`, `review_tenant_deletion`,
`set_tenant_deletion_legal_hold`, `extend_tenant_retention`, `restore_soft_deleted_tenant`,
`requeue_failed_tenant_purge`). The default retention period comes from Platform Settings.
The detail page shows the purge manifest (planned against deleted files and sign-in accounts,
rows removed per table, final checksum) and purge job runs (`get_platform_retention_detail`).
crm-worker performs the purge; it is idempotent and audited.

### Backups (`backups`)

Last full backup, next scheduled run (daily at 21:30 UTC, the crontab `deploy.sh` installs),
last restore check, failures in 30 days, the 50 most recent runs, _Run backup now_ and the
restore-request workflow (`get_backup_overview`, `request_backup_run`,
`request_database_restore`, `resolve_restore_request`). All require Super Admin MFA.

### Platform Settings (`platform-settings`)

- General (`set_platform_setting`, validated per key, audited with before and after):
  - `support_contact`: email, phone and hours shown on the under-review screen.
  - `onboarding_review_days`: the review time promised to owners.
  - `low_credit_threshold`: drives the Credits pages and the dashboard attention list.
  - `support_session_max_minutes`: 5 to 60; caps `request_support_session`.
  - `default_retention_days`: 30 to 3650; prefills the soft-delete form.
- Onboarding documents: label, description, required, active, order
  (`save_platform_onboarding_document_type`).
- Seat defaults: the per-role seat limit a new dealership starts with
  (`save_platform_role_seat_default`). Existing dealerships keep their own limits.
- Backend: `get_platform_settings`.

### Reports (`reports`)

Ten reports, each a complete aggregate across dealerships (one row per dealership, provider,
module, plan, service or day), returned whole by `get_platform_report(report, from, to)` and
downloadable as CSV. No customer data appears in any of them. Each run is audited
(`platform.report_viewed`). The range is at most two years.

| Report                 | Rows                                                                         |
| ---------------------- | ---------------------------------------------------------------------------- |
| Dealership usage       | per dealership: status, plan, branches, users, leads, bookings, Credits used |
| Dealership growth      | per day: new, activated, suspended                                           |
| Credit consumption     | per dealership: allocated, consumed, adjustments, balance now                |
| Module adoption        | per module: catalog state, dealerships with it on, adoption % (today)        |
| Plan usage             | per plan: dealerships, users, user limit, monthly Credits (today)            |
| Integration health     | per provider: dealerships, connections, failing, events, failed events       |
| Errors by service      | per service: errors, dealerships affected, last error and code               |
| Support usage          | per dealership: requests, approved, rejected, sessions, minutes              |
| Security events        | per day: failed sign-ins, lockouts, MFA failures, other                      |
| Retention and deletion | per deletion request: status, dates, legal hold, restore                     |

---

### Added 2026-12-28

| Page (slug)                       | What it does                                                                                                                                                                      | Behind it                                                                                      |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| My Alerts (`my-alerts`)           | Reviews waiting, late payments, no Credits, backups, broken connections, dealerships gone quiet. One row per problem, closed when fixed. Bell always; email for the serious ones. | `platform_incidents`, `detect_platform_incidents` (worker, every 5 minutes), `platform_emails` |
| Setup Progress (`setup-progress`) | 8 steps from first sign-in to first booking; who is stuck and where.                                                                                                              | `get_platform_setup_progress`                                                                  |
| Payments (`payments`)             | Price per plan or dealership, free trial, bills, payments received, who is late. Recorded only: no gateway, no GST invoice. Late means reminders, never a lock.                   | `organization_billing`, `platform_bills`, `platform_payments`                                  |
| Profit (`profit`)                 | What each dealership pays less calls and emails. AI cost is "Not known".                                                                                                          | `get_platform_profit`                                                                          |
| Announcements (`announcements`)   | One message as a bar in all or chosen dealerships; each person can close it.                                                                                                      | `platform_announcements`                                                                       |

- Plans: `grant_monthly_plan_credits` once a month; limits stop only new additions (`get_platform_plan_usage`).
- Module switch: `has_permission` is false for a module that is off (`permission_module`).
- Business Owners, Onboarding Reviews, Support Sessions and Audit Logs have pictures (`get_platform_page_pictures`);
  the dashboard shows the money once a price is set.

## 4. Business Owner onboarding

`src/features/auth/business-owner-onboarding.tsx` is a stepper: business information,
registered address, authorised contact, dealer information, billing, documents, review and
submit. Each step saves a draft (`save_tenant_onboarding_draft`, optimistic version, PT409 on
conflict), so the owner can leave and come back. Documents go straight to the private Tigris
bucket through `presign-upload`, which allows an onboarding owner to upload their own
company documents. The `onboarding-submit` function checks every required document type.

After approval the owner's dashboard shows **Your next step** until the first showroom exists: invite the
Client Admin, then who is still to accept, then who is setting up (`src/features/owner/owner-first-steps.tsx`).
The Client Admin's checklist counts nothing as done while there is no branch. Credits of the plan arrive
within 10 minutes of approval.

---

## 5. Support sessions

```mermaid
sequenceDiagram
  participant SA as Super Admin
  participant API as crm-api
  participant BO as Owner / Client Admin approver
  participant U as Dealership users
  SA->>API: support-session-request (purpose, capabilities, minutes)
  API-->>BO: email: support access requested
  BO->>API: support-session-accept
  Note over API: tenant -> SUPPORT_MAINTENANCE
  U-->>U: maintenance screen
  BO-->>BO: support control screen: countdown, recent actions, End session
  SA-->>SA: banner "SUPPORT SESSION - <dealership>" with countdown and End
  SA->>API: allowed configuration actions (audit tagged with support_session_id)
  BO->>API: support-session-end (or SA ends it, or it expires)
  Note over API: tenant -> ACTIVE
```

- Nothing changes until the dealership accepts.
- The session lasts at most the configured maximum (60 minutes hard ceiling).
- A session past its expiry counts as ended at once (`app_private.support_window_open`):
  users get the CRM back without waiting for the worker's expiry pass.
- Every audit row written while the session is open carries `metadata.support_session_id`
  (trigger `audit_logs_tag_support`).
- Passwords, MFA secrets and stored provider secrets cannot be revealed during a session.

---

### Fixing something inside a session (2026-12-28)

1. The request names parts: Branches, Teams and lead sharing, Car models and lists, Custom fields, Automation rules,
   Connection health (`app_private.support_areas`: label, permissions and the exact functions).
2. After the dealership accepts, the session page shows those parts. Each opens the dealership's own settings page at
   `/super-admin/support-sessions/<request>/<part>`, with its own cache.
3. The browser adds `x-support-session: <session>:<part>` only to calls on that part's list. crm-api calls
   `enter_support_call` first in the same transaction: session live, part accepted, function listed. A change is audited
   as `support.changed`, next to the function's own audit row.
4. Outside this gate an open session gives no access. `/functions/v1` handlers do not know the header, so provider
   connections, uploads, users and passwords stay closed.

Tests: `npm run test:support-that-fixes:sql`, `test:platform-plans:sql`, `test:platform-billing:sql`, `test:platform-alerts:sql`.

## 6. Backend inventory

### Migrations (`backend/db/migrations`)

| File                                            | Adds                                                                                                                                               |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `202612070001_super_admin_tenant_lifecycle.sql` | `require_platform_admin`, onboarding upload access, backup MFA, dealership details, provisioning v2, `set_tenant_status`, dealership page and KPIs |
| `202612070002_super_admin_business_owners.sql`  | account state, Business Owner page and detail, `platform_set_user_lock`, owner-action support                                                      |
| `202612070003_super_admin_onboarding.sql`       | public settings, configurable document types, onboarding drafts and state, submit checks                                                           |
| `202612070004_super_admin_commercial.sql`       | plan limits, `assign_tenant_plan`, entitlements, Credits grant v2, expiry, tenant credit detail                                                    |
| `202612070005_super_admin_support.sql`          | support window, access-context patches, support audit tagging, session detail, control screen, approver contacts                                   |
| `202612070006_super_admin_governance.sql`       | Super Admin page and management RPCs, security page, platform audit page and event, retention detail                                               |
| `202612070007_super_admin_settings.sql`         | platform settings read and write, seat defaults, support maximum                                                                                   |
| `202612070008_super_admin_dashboard.sql`        | dashboard KPIs, growth and usage series, wider attention, dashboard health                                                                         |
| `202612070009_super_admin_health.sql`           | `get_platform_health_signals`                                                                                                                      |
| `202612070010_super_admin_providers.sql`        | provider settings and new-connection guard, provider page and errors, event retry                                                                  |
| `202612070011_super_admin_reports.sql`          | `get_platform_report`                                                                                                                              |

Patches to existing functions read the live definition with `pg_get_functiondef`, replace an
anchor, skip if already patched and fail loudly if the anchor moved. Apply with
`infra/scripts/db-migrate.sh`.

### crm-api functions (`/functions/v1`)

`tenant-provision`, `platform-onboarding-review`, `onboarding-submit`, `platform-owner-action`,
`platform-admin-create`, `platform-admin-action`, `platform-health`,
`support-session-request` / `-accept` / `-end` / `-detail`, `presign-upload`,
`presign-download`.

### crm-worker

`expire_platform_credits` (every 10 minutes), support session expiry, tenant purge.

### Configuration

| Variable         | Service | Purpose                                                                                                                                                 |
| ---------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROMETHEUS_URL` | crm-api | Platform Health live metrics. Default `http://prometheus:9090`. In production, point it at the main server's Prometheus if this crm-api runs elsewhere. |
| `SITE_URL`       | crm-api | Links in invite, reset and review emails. Locally `http://localhost:56080`.                                                                             |
| Brevo, Mailpit   | crm-api | Invite, reset, onboarding and support emails. Locally they land in Mailpit.                                                                             |

---

## 7. Tests

- `tests/api/super-admin-platform-contract.test.ts`:
  - Navigation and routing for every slug.
  - Dashboard link allow-list.
  - Report catalog against the SQL, and the CSV carries every row.
  - Every `SECURITY DEFINER` function in the Super Admin migrations is guarded and pins
    `search_path`.
  - Patches are idempotent.
  - No `40001`.
  - crm-api registers the platform handlers.
- Rust (`cargo test -p functions`):
  - `platform_health` (Prometheus parsing, gap filling, alert filtering).
  - `platform_admins` (input validation, confirmation phrase).
  - Support notice routing.
- `tests/api/access-decision.test.ts`: access screen order.

SQL behaviour (support flow, admin guards, settings caps, provider guard, retry, every report
type) was exercised against the local database as the Super Admin, inside rolled-back
transactions.

---

## 8. Local walkthrough

1. `infra/scripts/db-migrate.sh`, then `JOBS=4 infra/scripts/build-images.sh crm-api crm-worker`
   and restart them. Run `npm run dev:local` and open http://localhost:3200.
2. Use the role switcher to become Super Admin. Create a dealership; the invite arrives in
   Mailpit (http://127.0.0.1:56025).
3. In a private window, as the owner: set a password (10+ characters), enrol TOTP, complete
   the stepper, upload documents, submit. Uploads go straight from the browser to the dev
   bucket, so its CORS rules must allow `http://localhost:3200` (methods GET, PUT, HEAD;
   headers `content-type`, `x-amz-checksum-sha256`); without that every upload fails while
   the presign succeeds. If the invite link has been used, the owner's detail page sends a
   password reset instead; it works with the session in the URL fragment.
4. As Super Admin: request changes, check the email, resubmit, approve. Suspending a
   dealership signs its users out, so they sign in again after reactivation. Assign a plan, change
   one module, grant Credits and check the dealership's ledger.
5. Support: request access, accept as the owner (control screen), sign in as a telecaller
   (maintenance screen), check the Super Admin banner, end the session, then confirm the
   audit row carries `support_session_id`.
6. Suspend the dealership (owner and staff see the locked screen), reactivate it, soft delete
   and restore it through Data Retention. Approving a deletion needs a second Super Admin:
   the one who asked cannot review it.
7. Users & Access: add a second Super Admin, and check that disabling the last one is
   refused.
8. Check Health (stop Prometheus to see the fallback), Providers, Security, Audit, Settings
   and Reports (download a CSV).

The local stack uses the production encryption key, so do not send real messages or press
Retry on provider events that would call a real provider.
