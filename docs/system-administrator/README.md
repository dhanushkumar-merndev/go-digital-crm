# System Administrator

The System Administrator is the Client Admin's full helper: same pages, plus the technical ones
(product decision 2026-12-23). The Client Admin stays on top.

Spec: AGENTS.md §24.7 (navigation), §54.8 (page PRD). The shared pages are described in
`docs/client-admin/README.md`. Since 2026-12-24 the Client Admin has the technical pages too.

## Who can do what

| Action                                    | Client Admin        | System Admin, all branches | System Admin, one / selected |
| ----------------------------------------- | ------------------- | -------------------------- | ---------------------------- |
| Create, edit or disable a System Admin    | Yes                 | No                         | No                           |
| Create, edit or disable a Client Admin    | No (Business Owner) | Yes                        | No                           |
| Custom roles: create, edit, copy, archive | Yes                 | Yes                        | View                         |
| Built-in roles: change permissions, reset | Yes                 | Yes, except their own role | View                         |
| Users below them                          | All branches        | All branches               | Own branches                 |
| Pages about settings every branch shares  | Yes                 | Yes                        | Hidden                       |
| Accept a support request                  | Yes                 | No                         | No                           |

## One System Administrator per branch

- A branch has at most one System Administrator of its own. A taken branch is not offered in the
  form, which names who holds it.
- One all-branches System Administrator can exist beside them. A second one is refused.
- Disabling a System Administrator frees their branches; enabling them again is refused while
  someone else holds one.
- Enforced by `app_private.assert_system_admin_coverage` from the two seat triggers, under the seat
  lock. `check_role_seat_available` answers first, so a refused person never gets a login. Existing
  data is not touched; the rule applies on the next change.

## Approvals, outcomes and duplicates (2026-12-26)

The System Administrator has the same Approvals page, approval rules, call outcomes, department custom
fields and customer merge as the Client Admin (`docs/client-admin/README.md`, 1b). Settings every branch
shares, and merging, need all branches.

## Built-in roles

- Permissions only, for this dealership only, with a reason. Name, key, level and MFA stay fixed.
- Business Owner and Client Admin roles are locked for everyone in the dealership.
- `role_permission_overrides` keeps each difference from the default. **Reset to default** undoes
  exactly those, and a default added by a later release still reaches a changed role.
- A trigger on `role_permissions` stops provisioning or a later default from bringing back a
  permission the dealership removed.
- `save_builtin_role_permissions`, `reset_builtin_role_permissions` and `set_role_module_access` are
  the only ways in; direct table writes are refused. Audited as `role.builtin_changed`,
  `role.builtin_reset` and `role.module_access_changed`.
- A role's sidebar is fixed in code: a permission change affects its data and buttons, not which
  pages are listed.

## Handover

- Disabling someone, or moving them to another role or branch, first shows their open work and offers
  one person, an equal share across the team, or "Leave for now". Finished work stays with them.
- Dashboard and Users show "open items without a working owner", with the same handover.

## Automation Rules

- When (lead created, stage or temperature changed, test drive completed, quotation sent, booking
  confirmed, vehicle delivered), only if (branch, source, stage, temperature), then (follow-up, task,
  notification). No customer messages and no lead assignment.
- `run_admin_automations` runs in the worker's minute pass: once per rule and event, 200 an hour per
  rule, and a record made by a rule never starts another. **Test** shows what would have matched.
- A new lead without an owner waits 10 minutes for one.

## System alerts

- `detect_admin_incidents` runs every 5 minutes: one alert when a problem opens, one when it is fixed.
- Serious (bell and email): connection failed, events failing, Credits finished, backup overdue.
  Warning (bell only): token ending, Credits low, user locked, rule failing.
- Client Admin and System Administrator are told for their own branches; problems of the whole
  dealership go to all-branches admins. The email is our own notice and is never charged.

## Failed events

System Health lists events that could not be used, with a plain reason. Retry, Retry all, or Ignore
with a reason. Customer details and secrets are never shown.

## Sign-in rules

On the Security page, changed only by an all-branches admin, with a reason (`security.sign_in_rules_changed`).

- **Sign out when idle:** Off by default, 15 minutes to 4 hours. Watched in the browser across tabs
  (`src/features/auth/session-expiry-guard.tsx`) with a 1-minute warning, never during a call. The
  mobile app does not use it.
- **Longest sign-in for staff:** 12 hours, 1, 3 or 7 days (default). Enforced by
  `app_private.current_session_expires_at`. Owner, admins and GM keep 3 hours
  (`app_private.sensitive_session`).
- **Authenticator code by role:** staff keep the staff length. Setup is on the website; the mobile app
  then asks for the code.
- No row in `organization_security_settings` means the defaults.

## One or selected branches

Automation and alert rules: own branches only, dealership-wide ones view only. Templates, the
first-call alert, the alert email switch and the sign-in rules: view only.

## Safety

- The last active Client Admin of a dealership cannot be disabled or given another role
  (`LAST_CLIENT_ADMIN`).
- Nobody gives a permission they do not hold, and nobody changes their own role.
- Every role change needs MFA (AAL2).
- An admin who gives out a role must hold everything in it. A migration that adds a permission to a
  manager role must add it to `client_admin` and `system_administrator` too; the SQL flow test
  checks this for every dealership.

## Test

`npm run test:system-admin:sql` (people and roles) and `npm run test:system-admin-operations:sql`
(handover, rules, alerts, events, sign-in) run as the demo users and roll back.
