# System Administrator

The System Administrator is the Client Admin's full helper: same pages, plus the technical ones
(product decision 2026-12-23). The Client Admin stays on top.

Spec: AGENTS.md §24.7 (navigation), §54.8 (page PRD). The shared pages are described in
`docs/client-admin/README.md`.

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

## Safety

- The last active Client Admin of a dealership cannot be disabled or given another role
  (`LAST_CLIENT_ADMIN`).
- Nobody gives a permission they do not hold, and nobody changes their own role.
- Every role change needs MFA (AAL2).
- An admin who gives out a role must hold everything in it. A migration that adds a permission to a
  manager role must add it to `client_admin` and `system_administrator` too; the SQL flow test
  checks this for every dealership.

## Test

`npm run test:system-admin:sql` runs every rule above as the demo users and rolls back.
