-- Client Admin, phase 2: Users (§54.6 §18-20).
--
-- * get_tenant_user_workspace gains team and data-scope filters and the statuses
--   LOCKED / MFA_ENROLLED / MFA_NOT_ENROLLED; each row carries its last sign-in, whether a
--   TOTP factor is verified and whether sign-in is locked; KPIs add MFA enabled and locked.
--   Patched from the live definition; the old 8-argument signature is dropped so PostgREST
--   resolves the call unambiguously (the new arguments all have defaults).
-- * Row actions: reset MFA, sign out everywhere, and the lookup/record pair the
--   tenant-user-access function uses for password reset and invite re-send. All are gated by
--   can_administer_tenant_user, so a branch-scoped administrator cannot act outside their
--   scope or above their authority.
-- * unlock_user_login checked only user.manage, so a branch-scoped administrator could clear
--   a lock anywhere in the tenant; it now uses the same gate.

create or replace function app_private.tenant_user_locked(target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from auth.users user_row
    join auth.login_lockouts lock_row
      on lock_row.locked_until > now()
     and (
       (lock_row.kind = 'password' and lock_row.subject = encode(
         pg_catalog.sha256(convert_to(lower(coalesce(user_row.email, '')), 'UTF8')), 'hex'))
       or (lock_row.kind = 'mfa' and lock_row.subject = user_row.id::text)
     )
    where user_row.id = target_user_id
  );
$$;
revoke all on function app_private.tenant_user_locked(uuid) from public, anon, authenticated;

create or replace function app_private.tenant_user_mfa_enrolled(target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from auth.mfa_factors factor_row
    where factor_row.user_id = target_user_id and factor_row.status = 'verified'
  );
$$;
revoke all on function app_private.tenant_user_mfa_enrolled(uuid) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_tenant_user_workspace(integer,integer,text,text,uuid,uuid,text,text)'::regprocedure);
  edits text[][] := array[
    -- 1. signature
    array[$a$target_mode text DEFAULT 'USER_ADMIN'::text)$a$,
          $r$target_mode text DEFAULT 'USER_ADMIN'::text, target_team_id uuid DEFAULT NULL::uuid, target_scope text DEFAULT 'ALL'::text)$r$],
    -- 2. validation
    array[$a$    or target_status not in ('ALL', 'ACTIVE', 'INACTIVE', 'MFA_REQUIRED')$a$,
          $r$    or target_status not in ('ALL', 'ACTIVE', 'INACTIVE', 'MFA_REQUIRED', 'LOCKED', 'MFA_ENROLLED', 'MFA_NOT_ENROLLED')
    or coalesce(target_scope, 'ALL') not in ('ALL', 'OWN_RECORDS', 'OWN_TEAM', 'ONE_BRANCH', 'SELECTED_BRANCHES', 'ALL_BRANCHES', 'ORGANIZATION')$r$],
    -- 3. filters
    array[$a$      or (target_status = 'MFA_REQUIRED' and eligible_row.mfa_required)
    )
      and (target_role_id is null or eligible_row.role_id = target_role_id)$a$,
          $r$      or (target_status = 'MFA_REQUIRED' and eligible_row.mfa_required)
      or (target_status = 'LOCKED' and app_private.tenant_user_locked(eligible_row.id))
      or (target_status = 'MFA_ENROLLED' and app_private.tenant_user_mfa_enrolled(eligible_row.id))
      or (target_status = 'MFA_NOT_ENROLLED' and not app_private.tenant_user_mfa_enrolled(eligible_row.id))
    )
      and (target_role_id is null or eligible_row.role_id = target_role_id)
      and (coalesce(target_scope, 'ALL') = 'ALL' or eligible_row.data_scope::text = target_scope)
      and (
        target_team_id is null
        or exists (
          select 1 from public.team_members team_filter_row
          where team_filter_row.organization_id = actor_organization_id
            and team_filter_row.team_id = target_team_id
            and team_filter_row.user_id = eligible_row.id
            and team_filter_row.active
        )
      )$r$],
    -- 4. KPIs over every manageable user
    array[$a$      count(*) filter (where eligible_row.mfa_required) as mfa_required
    from eligible_rows eligible_row$a$,
          $r$      count(*) filter (where eligible_row.mfa_required) as mfa_required,
      count(*) filter (where app_private.tenant_user_mfa_enrolled(eligible_row.id)) as mfa_enabled,
      count(*) filter (where app_private.tenant_user_locked(eligible_row.id)) as locked_users
    from eligible_rows eligible_row$r$],
    array[$a$      'mfa_required', eligible_summary.mfa_required
    )$a$,
          $r$      'mfa_required', eligible_summary.mfa_required,
      'mfa_enabled', eligible_summary.mfa_enabled,
      'locked_users', eligible_summary.locked_users
    )$r$],
    -- 5. per-row sign-in and security state
    array[$a$          'can_edit', true$a$,
          $r$          'can_edit', true,
          'last_sign_in_at', (
            select user_row.last_sign_in_at from auth.users user_row
            where user_row.id = page_row.id
          ),
          'invited', (
            select user_row.last_sign_in_at is null and user_row.email_confirmed_at is null
            from auth.users user_row where user_row.id = page_row.id
          ),
          'mfa_enrolled', app_private.tenant_user_mfa_enrolled(page_row.id),
          'locked', app_private.tenant_user_locked(page_row.id)$r$]
  ];
  edit text[];
begin
  if position('target_team_id' in definition) > 0 then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if position(edit[1] in definition) = 0 then
      raise exception 'get_tenant_user_workspace anchor not found: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  drop function public.get_tenant_user_workspace(integer,integer,text,text,uuid,uuid,text,text);
  execute definition;
end;
$patch$;
revoke all on function public.get_tenant_user_workspace(integer,integer,text,text,uuid,uuid,text,text,uuid,text) from public, anon;
grant execute on function public.get_tenant_user_workspace(integer,integer,text,text,uuid,uuid,text,text,uuid,text) to authenticated;

-- The administrator may act on this user: the same gate as editing them.
create or replace function app_private.assert_can_administer_user(
  target_user_id uuid,
  target_mode text
)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if coalesce(target_mode, '') not in ('USER_ADMIN', 'CLIENT_ADMIN_BOOTSTRAP')
    or not app_private.can_administer_tenant_user(auth.uid(), target_user_id, target_mode)
  then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
end;
$$;
revoke all on function app_private.assert_can_administer_user(uuid, text) from public, anon, authenticated;

-- What tenant-user-access needs to send a password reset or re-send an invite.
create or replace function public.tenant_user_access_target(
  target_user_id uuid,
  target_mode text default 'USER_ADMIN'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  perform app_private.assert_can_administer_user(target_user_id, target_mode);
  select jsonb_build_object(
    'user_id', profile_row.id,
    'email', lower(user_row.email),
    'full_name', profile_row.full_name,
    'organization_slug', organization_row.slug,
    'role_key', (
      select role_row.role_key from public.user_role_assignments assignment_row
      join public.roles role_row on role_row.id = assignment_row.role_id
      where assignment_row.user_id = profile_row.id and assignment_row.active
      order by role_row.authority_level desc limit 1
    ),
    'status', case
      when not profile_row.active then 'DISABLED'
      when app_private.tenant_user_locked(profile_row.id) then 'LOCKED'
      when user_row.last_sign_in_at is null and user_row.email_confirmed_at is null then 'INVITED'
      else 'ACTIVE'
    end
  ) into result
  from public.profiles profile_row
  join auth.users user_row on user_row.id = profile_row.id
  join public.organizations organization_row on organization_row.id = profile_row.organization_id
  where profile_row.id = target_user_id and profile_row.deleted_at is null;
  if result is null then
    raise exception using errcode = 'P0002', message = 'USER_NOT_FOUND';
  end if;
  return result;
end;
$$;
revoke all on function public.tenant_user_access_target(uuid, text) from public, anon;
grant execute on function public.tenant_user_access_target(uuid, text) to authenticated;

create or replace function public.record_tenant_user_access_action(
  target_user_id uuid,
  target_action text,
  target_result text,
  target_request_id uuid,
  target_mode text default 'USER_ADMIN'
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_org uuid;
begin
  perform app_private.assert_can_administer_user(target_user_id, target_mode);
  if target_action not in ('password_reset', 'resend_invite')
    or target_result not in ('SENT', 'FAILED') then
    raise exception using errcode = '22023', message = 'INVALID_ACCESS_ACTION';
  end if;
  select organization_id into target_org from public.profiles where id = target_user_id;
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    target_org, auth.uid(), 'tenant_user.' || target_action, 'auth_user', target_user_id::text,
    target_request_id, jsonb_build_object('result', target_result, 'mode', target_mode)
  );
end;
$$;
revoke all on function public.record_tenant_user_access_action(uuid, text, text, uuid, text) from public, anon;
grant execute on function public.record_tenant_user_access_action(uuid, text, text, uuid, text) to authenticated;

-- Removes the user's TOTP factors and signs them out; their next sign-in enrols again.
create or replace function public.tenant_user_reset_mfa(
  target_user_id uuid,
  target_reason text,
  target_mode text default 'USER_ADMIN'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_org uuid;
  factors_removed integer;
  sessions_removed integer;
  normalized_reason text := btrim(coalesce(target_reason, ''));
begin
  perform app_private.assert_can_administer_user(target_user_id, target_mode);
  if char_length(normalized_reason) < 5 or char_length(normalized_reason) > 500 then
    raise exception using errcode = '22023', message = 'REASON_REQUIRED';
  end if;
  with gone as (delete from auth.mfa_factors where user_id = target_user_id returning 1)
  select count(*) into factors_removed from gone;
  with gone as (delete from auth.sessions where user_id = target_user_id returning 1)
  select count(*) into sessions_removed from gone;
  select organization_id into target_org from public.profiles where id = target_user_id;
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    target_org, auth.uid(), 'security.mfa_reset', 'auth_user', target_user_id::text,
    jsonb_build_object('reason', normalized_reason, 'factors_removed', factors_removed,
      'sessions_revoked', sessions_removed, 'mode', target_mode)
  );
  return jsonb_build_object('factors_removed', factors_removed, 'sessions_revoked', sessions_removed);
end;
$$;
revoke all on function public.tenant_user_reset_mfa(uuid, text, text) from public, anon;
grant execute on function public.tenant_user_reset_mfa(uuid, text, text) to authenticated;

create or replace function public.tenant_user_revoke_sessions(
  target_user_id uuid,
  target_mode text default 'USER_ADMIN'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_org uuid;
  sessions_removed integer;
begin
  perform app_private.assert_can_administer_user(target_user_id, target_mode);
  with gone as (delete from auth.sessions where user_id = target_user_id returning 1)
  select count(*) into sessions_removed from gone;
  select organization_id into target_org from public.profiles where id = target_user_id;
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    target_org, auth.uid(), 'security.sessions_revoked', 'auth_user', target_user_id::text,
    jsonb_build_object('sessions_revoked', sessions_removed, 'mode', target_mode)
  );
  return jsonb_build_object('sessions_revoked', sessions_removed);
end;
$$;
revoke all on function public.tenant_user_revoke_sessions(uuid, text) from public, anon;
grant execute on function public.tenant_user_revoke_sessions(uuid, text) to authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.unlock_user_login(uuid)'::regprocedure);
  anchor text := $a$  if not app_private.has_permission(target_org, 'user.manage') then$a$;
  replacement text := $r$  if not (
    app_private.can_administer_tenant_user(auth.uid(), target_user_id, 'USER_ADMIN')
    or app_private.can_administer_tenant_user(auth.uid(), target_user_id, 'CLIENT_ADMIN_BOOTSTRAP')
  ) then$r$;
begin
  if position('can_administer_tenant_user' in definition) > 0 then
    return;
  end if;
  if position(anchor in definition) = 0 then
    raise exception 'unlock_user_login anchor not found';
  end if;
  execute replace(definition, anchor, replacement);
end;
$patch$;
