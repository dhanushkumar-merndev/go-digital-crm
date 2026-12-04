-- Restore the MFA rule (AGENTS.md §0.30, §7.2): privileged roles need TOTP before access.
--
-- The schema.sql baseline (024bc94) captured app_private.requires_mfa() as `select false`,
-- a manual override from the hosted database. With it, a password-only (aal1) session of a
-- Super Admin, Business Owner, Client Admin, System Administrator or GM had full access
-- through the API, and MFA was only a screen in the web app. This is the rule as written in
-- 202608150001_foundation_security_hardening.sql, unchanged.
create or replace function app_private.requires_mfa(target_organization_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select app_private.is_platform_admin()
    or coalesce((
      select profile_row.mfa_required
      from public.profiles profile_row
      where profile_row.id = auth.uid()
        and profile_row.active
        and profile_row.deleted_at is null
    ), false)
    or exists (
      select 1
      from public.user_role_assignments assignment_row
      join public.roles role_row
        on role_row.id = assignment_row.role_id
       and role_row.organization_id is not distinct from assignment_row.organization_id
      where assignment_row.user_id = auth.uid()
        and assignment_row.active
        and assignment_row.organization_id is not distinct from target_organization_id
        and (
          role_row.mfa_required
          or role_row.role_key in ('super_admin', 'business_owner', 'client_admin', 'system_administrator', 'gm_sales')
          or (
            assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION', 'PLATFORM')
            and exists (
              select 1
              from public.role_permissions role_permission_row
              join public.permissions permission_row on permission_row.id = role_permission_row.permission_id
              where role_permission_row.role_id = role_row.id
                and permission_row.permission_key in (
                  'user.manage', 'role.manage', 'integration.manage', 'credit.allocate',
                  'audit.view', 'support.request', 'support.approve'
                )
            )
          )
        )
    );
$$;

revoke all on function app_private.requires_mfa(uuid) from public, anon, authenticated;
