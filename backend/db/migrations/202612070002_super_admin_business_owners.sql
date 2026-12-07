-- Super Admin, part 2: Business Owners.
--
-- * app_private.account_state(user) derives one account status for any user:
--   LOCKED (banned by an administrator), DISABLED (profile inactive or deleted),
--   INVITED (never signed in, no password set), ACTIVE; plus a temporary sign-in
--   lockout flag from the brute-force guard.
-- * get_platform_business_owner_page / _detail feed the Business Owners pages.
-- * platform_set_user_lock locks or unlocks a dealership user (ends their sessions on lock,
--   clears brute-force lockouts on unlock). Super Admin + MFA, audited.
-- * platform_owner_action_target / platform_record_owner_action back the
--   `platform-owner-action` function (resend invite, password-reset email), which
--   sends the email itself and then records what happened.

create or replace function app_private.account_state(target_user_id uuid)
 returns jsonb
 language sql
 stable security definer
 set search_path to ''
as $function$
  select jsonb_build_object(
    'status', case
      when user_row.id is null then 'MISSING'
      when user_row.banned_until is not null and user_row.banned_until > now() then 'LOCKED'
      when profile_row.id is null or not profile_row.active or profile_row.deleted_at is not null
        then 'DISABLED'
      when user_row.last_sign_in_at is null and coalesce(user_row.encrypted_password, '') = ''
        then 'INVITED'
      else 'ACTIVE'
    end,
    'temporarily_locked', exists (
      select 1 from auth.login_lockouts lockout_row
      where lockout_row.locked_until > now()
        and (
          (lockout_row.kind = 'password'
            and lockout_row.subject = encode(pg_catalog.sha256(convert_to(lower(coalesce(user_row.email, '')), 'UTF8')), 'hex'))
          or (lockout_row.kind = 'mfa' and lockout_row.subject = target_user_id::text)
        )
    ),
    'mfa_enrolled', exists (
      select 1 from auth.mfa_factors factor_row
      where factor_row.user_id = target_user_id and factor_row.status = 'verified'
    ),
    'last_sign_in_at', user_row.last_sign_in_at,
    'invited_at', user_row.invited_at,
    'email_confirmed_at', user_row.email_confirmed_at,
    'banned_until', user_row.banned_until
  )
  from (select target_user_id as id) wanted
  left join auth.users user_row on user_row.id = wanted.id
  left join public.profiles profile_row on profile_row.id = wanted.id;
$function$;
revoke all on function app_private.account_state(uuid) from public;
grant execute on function app_private.account_state(uuid) to authenticated, service_role;

-- Every active Business Owner assignment, one row per owner and dealership.
create or replace function public.get_platform_business_owner_page(
  target_search text default null,
  target_account_status text default null,
  target_tenant_status text default null,
  target_page integer default 1,
  target_page_size integer default 25
)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare page_size integer := case when target_page_size in (25, 50, 100) then target_page_size else 25 end;
declare page_number integer := greatest(coalesce(target_page, 1), 1);
declare search_text text := nullif(btrim(coalesce(target_search, '')), '');
declare account_filter text := nullif(upper(btrim(coalesce(target_account_status, ''))), '');
declare tenant_filter text := nullif(upper(btrim(coalesce(target_tenant_status, ''))), '');
declare result jsonb;
begin
  perform app_private.require_platform_admin();
  if account_filter = 'ALL' then account_filter := null; end if;
  if tenant_filter = 'ALL' then tenant_filter := null; end if;

  with owners as materialized (
    select distinct on (profile_row.id, organization_row.id)
      profile_row.id,
      profile_row.full_name,
      profile_row.email,
      profile_row.phone,
      profile_row.created_at,
      organization_row.id as organization_id,
      organization_row.name as organization_name,
      organization_row.status as tenant_status,
      organization_row.primary_owner_id = profile_row.id as primary_owner,
      app_private.account_state(profile_row.id) as account
    from public.user_role_assignments assignment_row
    join public.roles role_row
      on role_row.id = assignment_row.role_id and role_row.role_key = 'business_owner'
    join public.profiles profile_row on profile_row.id = assignment_row.user_id
    join public.organizations organization_row
      on organization_row.id = assignment_row.organization_id
    where assignment_row.active
      and (search_text is null
        or profile_row.full_name ilike '%' || search_text || '%'
        or profile_row.email ilike '%' || search_text || '%'
        or profile_row.phone ilike '%' || search_text || '%'
        or organization_row.name ilike '%' || search_text || '%')
      and (tenant_filter is null or organization_row.status::text = tenant_filter)
    order by profile_row.id, organization_row.id
  ), filtered as materialized (
    select * from owners
    where account_filter is null
      or (account_filter = 'MFA_MISSING' and not (account->>'mfa_enrolled')::boolean)
      or (account_filter = 'LOCKED'
        and (account->>'status' = 'LOCKED' or (account->>'temporarily_locked')::boolean))
      or account->>'status' = account_filter
  ), all_owners as (
    -- KPIs ignore the filters so the tiles stay stable while searching.
    select app_private.account_state(assignment_row.user_id) as account
    from public.user_role_assignments assignment_row
    join public.roles role_row
      on role_row.id = assignment_row.role_id and role_row.role_key = 'business_owner'
    where assignment_row.active
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'kpis', (
      select jsonb_build_object(
        'total', count(*),
        'active', count(*) filter (where account->>'status' = 'ACTIVE'),
        'invited', count(*) filter (where account->>'status' = 'INVITED'),
        'mfa_enrolled', count(*) filter (where (account->>'mfa_enrolled')::boolean),
        'locked', count(*) filter (
          where account->>'status' = 'LOCKED' or (account->>'temporarily_locked')::boolean)
      ) from all_owners
    ),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', page_rows.id,
        'full_name', page_rows.full_name,
        'email', page_rows.email,
        'phone', page_rows.phone,
        'organization_id', page_rows.organization_id,
        'organization_name', page_rows.organization_name,
        'tenant_status', page_rows.tenant_status,
        'primary_owner', page_rows.primary_owner,
        'account_status', page_rows.account->>'status',
        'temporarily_locked', (page_rows.account->>'temporarily_locked')::boolean,
        'mfa_enrolled', (page_rows.account->>'mfa_enrolled')::boolean,
        'last_sign_in_at', page_rows.account->'last_sign_in_at',
        'created_at', page_rows.created_at
      ) order by page_rows.organization_name, page_rows.full_name, page_rows.id)
      from (
        select * from filtered
        order by organization_name, full_name, id
        limit page_size offset (page_number - 1) * page_size
      ) page_rows
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$function$;
revoke all on function public.get_platform_business_owner_page(text, text, text, integer, integer) from public, anon;
grant execute on function public.get_platform_business_owner_page(text, text, text, integer, integer) to authenticated, service_role;

create or replace function public.get_platform_business_owner_detail(target_user_id uuid)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare profile_row public.profiles%rowtype;
begin
  perform app_private.require_platform_admin();
  select * into profile_row from public.profiles where id = target_user_id;
  if not found or profile_row.organization_id is null then
    raise exception using errcode = 'P0002', message = 'BUSINESS_OWNER_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'profile', jsonb_build_object(
      'id', profile_row.id,
      'full_name', profile_row.full_name,
      'email', profile_row.email,
      'phone', profile_row.phone,
      'active', profile_row.active,
      'mfa_required', profile_row.mfa_required,
      'created_at', profile_row.created_at
    ),
    'account', app_private.account_state(target_user_id),
    'organization', (
      select jsonb_build_object(
        'id', organization_row.id,
        'name', organization_row.name,
        'slug', organization_row.slug,
        'status', organization_row.status,
        'primary_owner', organization_row.primary_owner_id = target_user_id
      )
      from public.organizations organization_row
      where organization_row.id = profile_row.organization_id
    ),
    'roles', coalesce((
      select jsonb_agg(jsonb_build_object(
        'role_key', role_row.role_key,
        'name', role_row.name,
        'data_scope', assignment_row.data_scope,
        'active', assignment_row.active
      ) order by role_row.name)
      from public.user_role_assignments assignment_row
      join public.roles role_row on role_row.id = assignment_row.role_id
      where assignment_row.user_id = target_user_id
    ), '[]'::jsonb),
    'sessions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', session_row.id,
        'created_at', session_row.created_at,
        'refreshed_at', session_row.refreshed_at,
        'aal', session_row.aal,
        'user_agent', left(coalesce(session_row.user_agent, ''), 160),
        'ip', host(session_row.ip)
      ) order by session_row.created_at desc)
      from auth.sessions session_row
      where session_row.user_id = target_user_id
    ), '[]'::jsonb),
    'history', coalesce((
      select jsonb_agg(item order by item->>'created_at' desc)
      from (
        select jsonb_build_object(
          'id', audit_row.id,
          'action', audit_row.action,
          'created_at', audit_row.created_at,
          'actor', actor_row.full_name,
          'metadata', audit_row.metadata - 'owner_email'
        ) as item
        from public.audit_logs audit_row
        left join public.profiles actor_row on actor_row.id = audit_row.actor_id
        where audit_row.organization_id = profile_row.organization_id
          and (audit_row.resource_id = target_user_id::text
            or audit_row.metadata->>'owner_id' = target_user_id::text
            or audit_row.metadata->>'target_user_id' = target_user_id::text)
        order by audit_row.created_at desc
        limit 30
      ) recent
    ), '[]'::jsonb)
  );
end;
$function$;
revoke all on function public.get_platform_business_owner_detail(uuid) from public, anon;
grant execute on function public.get_platform_business_owner_detail(uuid) to authenticated, service_role;

-- Lock / unlock a dealership user. Platform administrators are managed on Users & Access.
create or replace function public.platform_set_user_lock(
  target_user_id uuid,
  target_locked boolean,
  target_reason text,
  target_request_id uuid default null
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare target_org uuid;
declare target_email text;
declare ended_sessions integer := 0;
declare cleared integer := 0;
declare normalized_reason text := btrim(coalesce(target_reason, ''));
begin
  perform app_private.require_platform_admin();
  if char_length(normalized_reason) not between 5 and 1000 then
    raise exception using errcode = '22023', message = 'REASON_REQUIRED';
  end if;
  select profile_row.organization_id, lower(user_row.email)
    into target_org, target_email
  from auth.users user_row
  join public.profiles profile_row on profile_row.id = user_row.id
  where user_row.id = target_user_id
  for update of user_row;
  if not found or target_org is null then
    raise exception using errcode = 'P0002', message = 'TENANT_USER_NOT_FOUND';
  end if;

  if target_locked then
    -- `infinity` does not decode into chrono; a century is permanent enough.
    update auth.users set banned_until = now() + interval '100 years', updated_at = now()
    where id = target_user_id;
    with removed as (
      delete from auth.sessions where user_id = target_user_id returning 1
    )
    select count(*)::integer into ended_sessions from removed;
  else
    update auth.users set banned_until = null, updated_at = now() where id = target_user_id;
    with gone as (
      delete from auth.login_lockouts
      where (kind = 'password' and subject = encode(pg_catalog.sha256(convert_to(coalesce(target_email, ''), 'UTF8')), 'hex'))
         or (kind = 'mfa' and subject = target_user_id::text)
      returning 1
    )
    select count(*)::integer into cleared from gone;
    delete from auth.login_failures
    where (kind = 'password' and subject = encode(pg_catalog.sha256(convert_to(coalesce(target_email, ''), 'UTF8')), 'hex'))
       or (kind = 'mfa' and subject = target_user_id::text);
  end if;

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    target_org, auth.uid(),
    case when target_locked then 'security.account_locked' else 'security.account_unlocked' end,
    'auth_user', target_user_id::text, target_request_id,
    jsonb_build_object(
      'target_user_id', target_user_id,
      'reason', normalized_reason,
      'ended_sessions', ended_sessions,
      'lockouts_cleared', cleared,
      'platform', true
    )
  );
  return jsonb_build_object(
    'user_id', target_user_id,
    'locked', target_locked,
    'ended_sessions', ended_sessions
  );
end;
$function$;
revoke all on function public.platform_set_user_lock(uuid, boolean, text, uuid) from public, anon;
grant execute on function public.platform_set_user_lock(uuid, boolean, text, uuid) to authenticated, service_role;

-- What `platform-owner-action` may email, checked for the calling Super Admin.
create or replace function public.platform_owner_action_target(
  target_actor_id uuid,
  target_user_id uuid
)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare result jsonb;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if not exists (
    select 1
    from public.user_role_assignments assignment_row
    join public.roles role_row
      on role_row.id = assignment_row.role_id
     and role_row.organization_id is null
     and role_row.role_key = 'super_admin'
    join public.profiles profile_row on profile_row.id = assignment_row.user_id
    where assignment_row.user_id = target_actor_id
      and assignment_row.active
      and assignment_row.data_scope = 'PLATFORM'
      and profile_row.organization_id is null
      and profile_row.active
      and profile_row.deleted_at is null
  ) then
    raise exception using errcode = '42501', message = 'SUPER_ADMIN_REQUIRED';
  end if;
  select jsonb_build_object(
    'user_id', profile_row.id,
    'email', lower(user_row.email),
    'full_name', profile_row.full_name,
    'organization_id', profile_row.organization_id,
    'organization_slug', organization_row.slug,
    'tenant_status', organization_row.status,
    'account', app_private.account_state(profile_row.id)
  ) into result
  from public.profiles profile_row
  join auth.users user_row on user_row.id = profile_row.id
  join public.organizations organization_row on organization_row.id = profile_row.organization_id
  where profile_row.id = target_user_id
    and exists (
      select 1
      from public.user_role_assignments assignment_row
      join public.roles role_row
        on role_row.id = assignment_row.role_id and role_row.role_key = 'business_owner'
      where assignment_row.user_id = profile_row.id and assignment_row.active
    );
  if result is null then
    raise exception using errcode = 'P0002', message = 'BUSINESS_OWNER_NOT_FOUND';
  end if;
  return result;
end;
$function$;
revoke all on function public.platform_owner_action_target(uuid, uuid) from public, anon, authenticated;
grant execute on function public.platform_owner_action_target(uuid, uuid) to service_role;

create or replace function public.platform_record_owner_action(
  target_actor_id uuid,
  target_user_id uuid,
  target_action text,
  target_result text,
  target_request_id uuid default null
)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare target_org uuid;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if target_action not in ('resend_invite', 'password_reset')
    or target_result not in ('SENT', 'FAILED') then
    raise exception using errcode = '22023', message = 'INVALID_OWNER_ACTION';
  end if;
  select organization_id into target_org from public.profiles where id = target_user_id;
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    target_org, target_actor_id,
    case target_action
      when 'resend_invite' then 'tenant.owner_invite_resent'
      else 'security.password_reset_sent'
    end,
    'auth_user', target_user_id::text, target_request_id,
    jsonb_build_object('target_user_id', target_user_id, 'result', target_result, 'platform', true)
  );
end;
$function$;
revoke all on function public.platform_record_owner_action(uuid, uuid, text, text, uuid) from public, anon, authenticated;
grant execute on function public.platform_record_owner_action(uuid, uuid, text, text, uuid) to service_role;
