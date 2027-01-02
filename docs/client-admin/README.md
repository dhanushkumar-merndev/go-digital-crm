# Client Admin

The Client Admin configures one dealership: branches, teams, users, roles, routing, fields,
modules, AI spend and the audit trail. It does not work leads. This document describes each
Client Admin page, the backend behind it, the security rules and how to test them locally.

Spec: AGENTS.md §54.6 (page PRD), §24.6 and §24.10 (navigation), §8 (scope), §20.1 (one Credits
wallet), §31 (support sessions).

---

## 1. Security model

| Rule                                                                                    | Where it is enforced                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every configuration RPC needs MFA (AAL2), organization-wide scope and `role.manage`.    | `app_private.assert_tenant_configuration_admin()` (modules, AI switches) and `app_private.assert_custom_field_manager()` (custom fields). Fail with `42501`.                                                               |
| A user can only be managed inside the administrator's scope and below their authority.  | `app_private.can_administer_tenant_user(actor, target, mode)`; every user action calls `assert_can_administer_user`. `unlock_user_login` now uses it too (it used to allow any user).                                      |
| Built-in roles change only through the role RPCs, for one dealership, and can be reset. | `save_builtin_role_permissions` / `reset_builtin_role_permissions` / `set_role_module_access`; triggers refuse direct writes. Business Owner and Client Admin roles are locked. See `docs/system-administrator/README.md`. |
| A role can only grant permissions its author holds, and only to roles below the author. | `set_role_module_access` refuses with `PERMISSION_DELEGATION_CEILING_EXCEEDED` / `ROLE_PERMISSION_AUTHORITY_CEILING_EXCEEDED`.                                                                                             |
| Every write is audited with the reason given.                                           | `audit_logs` rows such as `role.archived`, `role.module_access_changed`, `module.tenant_disabled`, `ai.feature_disabled`, `custom_field.updated`, `security.mfa_reset`.                                                    |
| Conflicts return HTTP 409.                                                              | `PT409` (`STALE_CUSTOM_FIELD_VERSION`, `ROLE_STILL_ASSIGNED`), never `40001`.                                                                                                                                              |
| The Client Admin never sees a password, TOTP secret or provider secret.                 | Access emails are one-time links sent by crm-api; MFA reset deletes factors, it never reads them.                                                                                                                          |

---

## 1a. Added 2026-12-24

Migrations `202612240007`–`202612240011`. Test: `npm run test:client-admin:sql` (rolled back).

| Feature                             | Where                                 | Backend and rules                                                                                                                                                                                                                                                                                                  |
| ----------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Technical pages                     | Platform and Monitoring menus         | Security, Automation Rules, Templates, System Health and Backup & Data Management, as described in `docs/system-administrator/README.md`.                                                                                                                                                                          |
| Customers                           | Sidebar                               | The existing customer list, in the caller's branches.                                                                                                                                                                                                                                                              |
| Remove a connection                 | Integrations, row menu and side panel | `get_connection_removal_impact`, `remove_integration_connection`: reason required, key deleted, API keys revoked, connection soft deleted. Old leads and chats stay and can still be edited.                                                                                                                       |
| Leave                               | Users, row menu                       | `staff_leave`. New leads, round robin and handover skip the person on those days; with everyone away the lead waits in the team queue. Existing leads stay unless handed over.                                                                                                                                     |
| New people and leads                | Users; Teams, member row              | A telecaller added to a team gets new leads at once, a consultant gets the leads sent to Sales; **Manage members** turns either off for one person. Someone who has not accepted the invite yet is skipped, as if on leave.                                                                                        |
| Lead routing                        | Lead & Assignment Settings            | `route_new_lead`: first matching rule, then the connection's team, then the branch's default team, then its only team. Used by connected apps, the website, manual entry and imports. "Route them now" handles older leads without a team. Only all-branches admins add dealership-wide rules or change the order. |
| Working hours                       | Branches; Lead & Assignment Settings  | `branches.working_hours` per day, `branch_holidays`, `organizations.sla_open_hours_only` (off by default). When on, the first-call alert and lead SLA of new leads count open minutes only. A branch without hours counts every minute.                                                                            |
| Reasons                             | CRM Configuration, Reasons & sources  | `crm_lists`: lost reasons and follow-up reasons, on web and mobile. Records keep the text they were saved with.                                                                                                                                                                                                    |
| Lead sources                        | Same tab                              | Off hides a source from manual entry. A connected app still saves its leads. `Manual` cannot be switched off.                                                                                                                                                                                                      |
| Custom fields on leads and bookings | Lead page; booking side panel         | `get_record_custom_fields`, `save_record_custom_fields`. Departments: see 1b.                                                                                                                                                                                                                                      |
| Add many users                      | Users                                 | CSV, at most 100 people, checked first. Each row goes through the normal invitation, so role, branch and seat limits apply.                                                                                                                                                                                        |
| Fill empty fields by itself         | Credits & Usage, AI features          | `FIELD_AUTO_FILL`, on by default. AI fills empty requirement fields after a call summary, marked and undoable. Rules: AGENTS.md §19.                                                                                                                                                                               |
| Setup checklist                     | Dashboard                             | `get_setup_checklist`; hidden when every step is done.                                                                                                                                                                                                                                                             |

A one-branch or selected-branches System Administrator has the same, for their own branches only.
Changes every branch shares need all branches.

---

## 1b. Added 2026-12-26

Migrations `202612260001`–`202612260005`. Test: `npm run test:approvals:sql` (rolled back). Rules: AGENTS.md §9.11 and §27.

| Feature                      | Where                                     | Backend and rules                                                                                                                             |
| ---------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Discount limits by role      | Targets & Approval Rules, Approval rules  | `save_approval_rule` with `role_limits`. Quotations above the limit wait for the first role that covers them.                                 |
| Cancellations and transfers  | Same tab                                  | `save_action_approval_rule`, for all branches or one. Off by default.                                                                         |
| Approvals page               | Sidebar                                   | Discounts, Cancellations & transfers, Answered. Refusing needs a reason; the person who asked is told.                                        |
| Own call outcomes            | CRM Configuration, Reasons & sources      | `save_call_outcomes`. At least one outcome must count as Connected. Old calls keep their words. The mobile app still shows the standard list. |
| Custom fields in departments | Custom Fields                             | Finance, Insurance, RTO, Exchange, Delivery, Customer Relationship, fitting jobs, stock vehicles.                                             |
| Merge duplicates             | Customers, Possible duplicates and Merged | `merge_customers`, `undo_customer_merge` (30 days), `set_customers_not_duplicate`. All-branches admins only.                                  |

Fixed with it: the Call / log picker (`get_call_party_options`) timed out for people with thousands of
leads; telecallers of older dealerships could not finish a logged call (`call.update` missing); a Team
Manager could not move a lead already with Sales.

## 1c. Added 2026-12-28

Credits & Usage shows what the plan allows (users, branches, storage, connections, reports) and warns at 80%; a full
limit stops only new additions. A module the Super Admin switched off is refused by the server too, and its data is kept.
A bar under the header shows announcements from Go Digital.

## 2. Pages

### Dashboard (`/client-admin/dashboard`)

One RPC, `get_admin_overview`, extended by `app_private.admin_overview_extras` (migration
`202612070013`).

- **KPIs:** branches, users, sales users, operations users, leads today, bookings this month, integrations (org-wide only), Credits remaining (org-wide only), MFA required, pending admin issues.
- **Requires attention:** failed integrations, lead mapping errors in 7 days, locked users, MFA not enrolled, low Credits, unassigned leads older than the SLA, branches without a team, inactive branches, no lead source. Each item links to the filtered page.
- **Charts (ECharts):** 30-day activity line (active users, leads, bookings, integration events), users by role donut, branch overview bar (users, leads, bookings).

### Users (`/client-admin/users`)

`get_tenant_user_workspace` (migration `202612070014`).

- Filters: search, role, branch, team, data scope, status (active, disabled, locked, MFA enrolled, MFA not enrolled).
- KPIs add MFA enabled and locked accounts; rows show last login, invited, locked and MFA state.
- Row menu (`users/user-access-actions.tsx`):

  | Action               | Backend                                                                |
  | -------------------- | ---------------------------------------------------------------------- |
  | Edit role/scope/team | `update_tenant_user` (existing)                                        |
  | Resend invitation    | crm-api `tenant-user-access` (`resend_invite`), only for invited users |
  | Send password reset  | crm-api `tenant-user-access` (`password_reset`), Brevo/Mailpit email   |
  | Reset MFA            | `tenant_user_reset_mfa` (reason required; ends every session)          |
  | Sign out everywhere  | `tenant_user_revoke_sessions`                                          |
  | Disable / Enable     | `update_tenant_user` with `active` toggled                             |

  `tenant-user-access` looks the user up as the caller (`tenant_user_access_target`, so scope
  and MFA are checked), refuses disabled or locked accounts, sends, then records
  `tenant_user.<action>` through `record_tenant_user_access_action`.

### Roles & Permissions (`/client-admin/roles-permissions`)

- Create and edit custom roles (existing `save_delegated_role`).
- Change a built-in role's permissions for this dealership, with a reason, and reset it to the default.
- **Clone as custom role** starts a new role from any role's permissions. Permissions the caller cannot grant are left out, and the dialog says which.
- **Archive / Restore** (`set_custom_role_archived`, migration `202612070015`): custom roles only, and only when nobody holds the role. An archived role keeps its history and cannot be given to anyone (`assert_tenant_user_assignment` refuses it).

### Custom Fields (`/client-admin/custom-fields`)

- **Edit** (`update_custom_field_definition`): label, help text (up to 300 characters), options, required, and the roles that see and edit the field. With no role ticked, every role sees the field. A role that edits a field must also see it. Administrators always see and edit every field.
- **Order:** up and down arrows (`move_custom_field_definition`, migration `202612070020`) swap a field with its neighbour inside its module. `reorder_custom_fields` sets a whole module's order in one call.
- Customer 360 honours this: `get_customer_360_edit_data` and the Sales Consultant 360 hide fields the viewer may not see. The edit form shows help text and locks read-only fields. `update_customer_360` skips fields the caller may not edit.

### Modules & Access (`/client-admin/modules-access`)

`get_tenant_module_access` (migration `202612070016`).

- One card per module, with status (Enabled, Turned off, Not in plan, Expired), users with access, branches and 30-day usage.
- **The switch** (`set_tenant_module_enabled`, reason required) turns a plan module off for the whole dealership. The Super Admin's entitlement is untouched; `get_my_disabled_modules` hides the module from every sidebar and the route refuses it. A module outside the plan cannot be switched on (`MODULE_NOT_ENTITLED`).
- **Configure access** opens a sheet listing every role at No access, View or Manage:
  - View = the module's `*.view` permissions (plus `inventory.stock_check`).
  - Manage = every permission of the module.
  - Custom roles change through `set_role_module_access`; built-in presets are read-only.
  - A mix that matches neither level shows as "Custom mix".
- **Limit:** access grants permissions (RLS, data and actions). It does not add another department's pages to a role's sidebar, which is fixed per role in `src/config/navigation`.

### AI & Usage (`/client-admin/ai-usage`)

`get_tenant_ai_usage(7 | 30 | 90)` needs org-wide scope and `credit.view`.

- **KPIs:** Credits allocated, remaining, used in the period (net of refunds), used today, used this month, active AI users, tracking boosts, features on.
- **Charts:** usage per day by feature (line), share by feature (donut), top users (bar).
- **Usage by user:** top 25.
- **AI feature switches** (`set_tenant_ai_feature`, reason required): transcription, call summary, field suggestions, business summary, image and content AI, competitor comparison, review drafts.
  - A feature that is off makes `reserve_ai_credits`, `consume_platform_ai_credits` and `consume_credits` raise `AI_FEATURE_DISABLED` before any charge.
  - crm-api and the worker report that code. The business summary falls back to its free rule-based version.
  - Saved AI output stays readable.

Only the Super Admin adds Credits (§20.1).

### Audit Logs (`/client-admin/audit-logs`, also System Administrator)

`get_tenant_audit_page` and `get_tenant_audit_event` (migration `202612070017`).

- Same visibility as before: `audit.view` with MFA. Branch rows show only inside the caller's branch scope.
- Filters: user name or email, module (the action prefix), result, branch, date range (India time), action and resource text. Keyset paging on `(created_at, id)` at 25/50/100 rows.
- Columns: time, user and role, branch, module, action (with a Support badge for actions in a support session), resource, result and detail.
- A row opens a sheet with the full record:
  - request id;
  - whether a client address was recorded (the hash is never shown);
  - the support session;
  - the recorded changes and metadata.

### Scheduled email reports (top of Reports; Business Owner sees it read-only)

Migration `202612090046`. The Client Admin turns on a **weekly** email (last Monday–Sunday,
sent Monday 9:00 am IST) and a **monthly** one (last month, sent on the 1st at 9:00 am), and
ticks the roles that get them. Each person gets the numbers for their own job and showrooms,
compared with the period before, plus a "needs your attention" list and one table:

| Role                                                                | Numbers                                                                             | Table                                        |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------- |
| Business Owner, Client Admin                                        | leads, qualified, test drives, bookings, deliveries, booking value, lead to booking | each showroom                                |
| GM Sales                                                            | the same for their showrooms                                                        | each showroom, top 5 lead sources            |
| Sales Manager, Team Manager                                         | leads, calls, follow-ups done, test drives, quotations, bookings                    | each consultant and telecaller               |
| Inventory Manager                                                   | cars received, requests done, delivered, in stock, stock value, bookings waiting    | each executive: taken, done, failed, on time |
| Finance, Insurance, RTO, Delivery, Exchange, Customer care managers | cases opened, completed, open, overdue                                              | each person                                  |

- **Preview** shows the exact email for any role; **Send test to me** and **Send now** (asks to
  confirm) queue it. Recent sends list sent / sending / failed with the reason.
- Sent from the platform Brevo account (`MAIL_FROM_EMAIL`) by the `crm-worker` `report_email`
  task, never charged to the dealership. `report_email_runs` keeps one row per recipient, so a
  scheduled period goes out once; temporary Brevo failures retry up to 3 times.
- People without a working address (and demo `.invalid` addresses) are skipped.

### Facebook Messenger and Instagram Direct (Integrations → Meta, 2026-12-10)

The Facebook Page connection (the dealership's own Meta app) also carries the Page's
Messenger chats and the Instagram professional account linked to that Page. Saving the
connection checks which permissions the Page token has:

| Permission on the token                                                                      | What turns on                                                  |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `pages_messaging`                                                                            | Messenger. The Page is subscribed to `leadgen,messages`.       |
| `instagram_basic` + `instagram_manage_messages`, and an Instagram account linked to the Page | Instagram Direct. Its account id is mapped to the same branch. |

Instagram webhooks cannot be subscribed through the API (Meta docs, subscribed_apps):
in the Meta app, Webhooks → Instagram, add the same callback URL and verify token and
subscribe to `messages`. Outside testers, the app needs Advanced Access for these
permissions (App Review) and must be live.

- A customer message lands in the Inbox as a Messenger or Instagram thread named after the
  sender (looked up once with the Page token; Meta may withhold it). Until it is linked to a
  lead it is a fresh enquiry: the Telecallers of that branch's teams see it (migration
  `202612100051`), as do managers with branch scope. There is no phone, so
  staff pick the lead with **Work on this lead**: the picker lists the branch's leads,
  searchable by name or phone, and linking also sets the thread's customer.
- Replies are plain text, sent as a standard response, only within 24 hours of the
  customer's last message (Instagram up to 1,000 bytes, Messenger 2,000 characters). After
  that the composer explains why; the CRM sends no message tags.
- Code: `provider_webhooks.rs` (routing), `crm-worker` `provider_events.rs` (`meta_message`),
  `send_message.rs` (`meta_reply`), migration `202612100050`. Checks:
  `tests/sql/meta-messaging.sql`, `tests/api/meta-messaging-contract.test.ts`.

### Reports (`/client-admin/reports`, also System Administrator)

Client Admin and System Administrator request the administration reports, not the sales
exports (migration `202612070018`). Each report is checked against its own permission in
`request_report_export`, and `get_report_export_payload` builds it:

| Report             | Permission                                 |
| ------------------ | ------------------------------------------ |
| User Activity      | `user.manage`                              |
| User Distribution  | `user.manage`                              |
| Login & security   | `user.manage`                              |
| Branch Usage       | `user.manage`                              |
| Assignment Health  | `user.manage`                              |
| Module Usage       | `user.manage`                              |
| Integration Health | `integration.view` or `integration.manage` |
| Integration Errors | `integration.view` or `integration.manage` |
| AI usage           | `credit.view`                              |
| Audit log export   | `audit.view` (up to 10,000 rows)           |

The worker generates the file (CSV, Excel or PDF) into private storage. Downloads use a
short-lived signed link.

### Support & Maintenance (`/client-admin/support-maintenance`)

Same workspace as the Business Owner's. Before migration `202612070019` only the Business
Owner could accept a Super Admin support request, even though Client Admins were emailed as
approvers. Now `decide_support_session_request` and `can_decide` accept an organization-wide
Client Admin too.

### Visual design (2026-12-07)

The owner asked for pages that show more than numbers. Shared pieces live in
`src/components/shared/meter.tsx`:

- `Meter`: a labelled bar with "x of y" and a percentage, coloured by `healthTone` (green from 90%,
  amber from 60%, red below). It can link to a filtered page.
- `SegmentBar`: one stacked bar with clickable legend chips, used as a status filter.
- `ScoreRing`: a ring showing a 0–100 score.

Where they are used:

- **Dashboard:** a Setup health card (ScoreRing plus Meters for active users, MFA, branches with a team and healthy integrations), activity tabs that show one line at a time, and branches side by side as bars.
- **Users:** a status strip (Active, Invited, Locked, Disabled) whose chips filter the table, plus MFA and signed-in-this-week meters.
- **Roles:** the size of each role's permission set as a bar.
- **Modules:** each card's role access as a SegmentBar (Manage, View, Mixed, None).
- **AI & Usage:** a Credits wallet meter with days left at this month's pace, and a share bar per feature.
- **Audit:** a coloured icon per module.
- **Reports:** report tiles with an icon and a one-line description.

### Unchanged pages

Branches, Teams, Lead & Assignment Settings, CRM Configuration, Integrations, Targets &
Approval Rules, Vehicle and Competitor catalogs, and Company & Compliance keep their existing
workspaces.

### Shared with the System Administrator (2026-12-23)

Handover of open work (Dashboard, Users) and System alerts (Alerts & Notifications) are described in
`docs/system-administrator/README.md`.

---

## 3. Migrations

| File                                               | What it adds                                                                     |
| -------------------------------------------------- | -------------------------------------------------------------------------------- |
| `202612070013_client_admin_dashboard.sql`          | Dashboard extras: KPIs, 30-day activity, branch overview                         |
| `202612070014_client_admin_users.sql`              | User filters and statuses, access target/action audit, MFA reset, session revoke |
| `202612070015_client_admin_roles_fields.sql`       | Role archive; field help text, order, visible/editable roles; 360 enforcement    |
| `202612070016_client_admin_modules_ai.sql`         | Tenant module switch, role module access, AI feature switches and usage          |
| `202612070017_client_admin_audit.sql`              | Filtered keyset audit page and event detail                                      |
| `202612070018_client_admin_reports.sql`            | Ten administration report types                                                  |
| `202612070019_client_admin_support_approver.sql`   | Client Admin can decide support requests                                         |
| `202612070020_custom_field_move.sql`               | Move one custom field up or down                                                 |
| `202612070021_client_admin_user_status_counts.sql` | Users: `INVITED` status filter, invited and signed-in-this-week counts           |

Functions changed in place were patched from their live `pg_get_functiondef`, so later edits
to them are kept.

---

## 4. Testing locally

- **API contract tests:** `npx vitest run tests/api/client-admin-contract.test.ts`, which is also part of `npm run test:api`.
- **Rust:** `cargo test -j 4 -p functions tenant_user_access`.
- **Browser:**
  1. Run `npm run dev:local`.
  2. Use the Client Admin demo login on http://localhost:3200.
  3. Mail from password reset and invites arrives in Mailpit at http://127.0.0.1:56025.
- **Undo test changes afterwards.** An archived test role and the AI switch rows (`organization_ai_feature_settings`) are left behind; remove them as `postgres` once you are done.
