-- Super Admin, phase 6: governance.
--
-- Users & Access manages platform administrators only (product decision 2026-12-07):
-- list, add (through crm-api `platform-admin-create`), disable and enable. Guards: nobody
-- disables themselves, and the last active Super Admin cannot be disabled.
-- Security and Audit become platform-wide read models (every dealership, keyset pages).
-- Retention gets a detail read model with the purge manifest.
--
-- Every function checks platform admin + MFA itself; nothing here relies on RLS.

create or replace function app_private.require_platform_admin()
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not (app_private.is_platform_admin() and app_private.mfa_policy_satisfied(null)) then
    raise exception using errcode = '42501', message = 'PLATFORM_ADMIN_REQUIRED';
  end if;
end;
$$;
revoke all on function app_private.require_platform_admin() from public;
grant execute on function app_private.require_platform_admin() to authenticated, service_role;

-- ---------------------------------------------------------------------------------------
-- Users & Access
-- ---------------------------------------------------------------------------------------

create or replace function public.get_platform_admin_page(
  target_search text default null,
  target_status text default 'ALL',
  target_page integer default 1,
  target_page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  page_size integer := case when target_page_size in (25, 50, 100) then target_page_size else 25 end;
  page_number integer := greatest(coalesce(target_page, 1), 1);
begin
  perform app_private.require_platform_admin();
  if target_status not in ('ALL', 'ACTIVE', 'INACTIVE') then
    raise exception using errcode = '22023', message = 'INVALID_STATUS_FILTER';
  end if;

  return (
    with admins as (
      select
        profile_row.id,
        profile_row.full_name,
        profile_row.email,
        profile_row.active,
        profile_row.created_at,
        user_row.last_sign_in_at,
        exists (
          select 1 from auth.mfa_factors factor_row
          where factor_row.user_id = profile_row.id and factor_row.status = 'verified'
        ) as mfa_enrolled,
        (
          select creator.full_name
          from public.audit_logs audit_row
          join public.profiles creator on creator.id = audit_row.actor_id
          where audit_row.action = 'platform.admin_created'
            and audit_row.resource_id = profile_row.id::text
          order by audit_row.created_at
          limit 1
        ) as created_by
      from public.profiles profile_row
      join auth.users user_row on user_row.id = profile_row.id
      where profile_row.organization_id is null
        and profile_row.deleted_at is null
        and exists (
          select 1
          from public.user_role_assignments assignment_row
          join public.roles role_row on role_row.id = assignment_row.role_id
          where assignment_row.user_id = profile_row.id
            and assignment_row.organization_id is null
            and role_row.role_key = 'super_admin'
        )
    ),
    filtered as (
      select * from admins
      where (target_status = 'ALL'
             or (target_status = 'ACTIVE' and active)
             or (target_status = 'INACTIVE' and not active))
        and (search_value is null
             or full_name ilike '%' || search_value || '%'
             or email ilike '%' || search_value || '%')
    )
    select jsonb_build_object(
      'kpis', jsonb_build_object(
        'total', (select count(*) from admins),
        'active', (select count(*) from admins where active),
        'mfa_enrolled', (select count(*) from admins where mfa_enrolled),
        'locked', (
          select count(*) from auth.login_lockouts
          where locked_until > now()
        )
      ),
      'viewer_id', auth.uid(),
      'total', (select count(*) from filtered),
      'rows', coalesce((
        select jsonb_agg(to_jsonb(page_row) order by page_row.full_name, page_row.id)
        from (
          select * from filtered
          order by full_name, id
          limit page_size offset (page_number - 1) * page_size
        ) page_row
      ), '[]'::jsonb)
    )
  );
end;
$$;
revoke all on function public.get_platform_admin_page(text, text, integer, integer) from public, anon;
grant execute on function public.get_platform_admin_page(text, text, integer, integer) to authenticated;

-- Service only: platform profiles may only be changed by the service role (see
-- validate_profile_update), so crm-api `platform-admin-action` checks the caller is a
-- Super Admin with MFA and calls this with their id; the id is checked again here.
drop function if exists public.platform_admin_set_active(uuid, boolean, text, uuid);
create or replace function public.platform_admin_set_active(
  target_actor_id uuid,
  target_user_id uuid,
  target_active boolean,
  target_reason text,
  target_request_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  reason_value text := btrim(coalesce(target_reason, ''));
  admin_row public.profiles%rowtype;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if not exists (
    select 1 from public.profiles profile_row
    join public.user_role_assignments assignment_row
      on assignment_row.user_id = profile_row.id and assignment_row.organization_id is null
     and assignment_row.active
    join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'super_admin'
    where profile_row.id = target_actor_id and profile_row.active
  ) then
    raise exception using errcode = '42501', message = 'PLATFORM_ADMIN_REQUIRED';
  end if;
  if char_length(reason_value) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'REASON_REQUIRED';
  end if;
  if target_user_id = target_actor_id then
    raise exception using errcode = '22023', message = 'CANNOT_CHANGE_SELF';
  end if;

  -- One writer at a time, so two admins cannot disable each other into zero.
  perform pg_advisory_xact_lock(hashtext('platform_admin_set_active'));

  select profile_row.* into admin_row
  from public.profiles profile_row
  where profile_row.id = target_user_id
    and profile_row.organization_id is null
    and exists (
      select 1 from public.user_role_assignments assignment_row
      join public.roles role_row on role_row.id = assignment_row.role_id
      where assignment_row.user_id = profile_row.id
        and assignment_row.organization_id is null
        and role_row.role_key = 'super_admin'
    )
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'PLATFORM_ADMIN_NOT_FOUND';
  end if;
  if admin_row.active = target_active then
    return jsonb_build_object('user_id', target_user_id, 'active', target_active, 'changed', false);
  end if;

  if not target_active and (
    select count(*)
    from public.profiles profile_row
    join public.user_role_assignments assignment_row
      on assignment_row.user_id = profile_row.id and assignment_row.organization_id is null
     and assignment_row.active
    join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'super_admin'
    where profile_row.active and profile_row.deleted_at is null and profile_row.id <> target_user_id
  ) < 1 then
    raise exception using errcode = '22023', message = 'LAST_PLATFORM_ADMIN';
  end if;

  update public.profiles
  set active = target_active, updated_at = now(), version = version + 1
  where id = target_user_id;
  update public.user_role_assignments assignment_row
  set active = target_active
  from public.roles role_row
  where role_row.id = assignment_row.role_id
    and role_row.role_key = 'super_admin'
    and assignment_row.user_id = target_user_id
    and assignment_row.organization_id is null;
  -- A disabled admin is signed out everywhere and cannot sign back in.
  update auth.users
  set banned_until = case when target_active then null else 'infinity'::timestamptz end
  where id = target_user_id;
  if not target_active then
    delete from auth.sessions where user_id = target_user_id;
  end if;

  insert into public.audit_logs (actor_id, action, resource_type, resource_id, request_id, metadata)
  values (
    target_actor_id,
    case when target_active then 'platform.admin_enabled' else 'platform.admin_disabled' end,
    'platform_admin', target_user_id::text, target_request_id,
    jsonb_build_object('platform', true, 'reason', reason_value, 'email', admin_row.email)
  );
  return jsonb_build_object('user_id', target_user_id, 'active', target_active, 'changed', true);
end;
$$;
revoke all on function public.platform_admin_set_active(uuid, uuid, boolean, text, uuid) from public, anon, authenticated;
grant execute on function public.platform_admin_set_active(uuid, uuid, boolean, text, uuid) to service_role;

-- Service only: crm-api has invited the auth user; this makes them a Super Admin. The
-- caller's id is checked again here, so a forged request cannot name another actor.
create or replace function public.provision_platform_admin(
  target_user_id uuid,
  target_full_name text,
  target_email text,
  target_actor_id uuid,
  target_reason text,
  target_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  role_id_value uuid;
  existing_organization uuid;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if not exists (
    select 1 from public.profiles profile_row
    join public.user_role_assignments assignment_row
      on assignment_row.user_id = profile_row.id and assignment_row.organization_id is null
     and assignment_row.active
    join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'super_admin'
    where profile_row.id = target_actor_id and profile_row.active
  ) then
    raise exception using errcode = '42501', message = 'PLATFORM_ADMIN_REQUIRED';
  end if;
  if char_length(btrim(coalesce(target_full_name, ''))) not between 2 and 120
     or char_length(btrim(coalesce(target_reason, ''))) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'INVALID_PLATFORM_ADMIN';
  end if;

  select organization_id into existing_organization from public.profiles where id = target_user_id;
  if existing_organization is not null then
    raise exception using errcode = '22023', message = 'USER_BELONGS_TO_DEALERSHIP';
  end if;

  select id into role_id_value from public.roles
  where role_key = 'super_admin' and organization_id is null;

  insert into public.profiles (id, organization_id, full_name, email, active, mfa_required)
  values (target_user_id, null, btrim(target_full_name), lower(btrim(target_email)), true, true)
  on conflict (id) do update
    set full_name = excluded.full_name, active = true, mfa_required = true,
        deleted_at = null, updated_at = now();

  if not exists (
    select 1 from public.user_role_assignments
    where user_id = target_user_id and role_id = role_id_value and organization_id is null
  ) then
    insert into public.user_role_assignments (organization_id, user_id, role_id, data_scope, active, granted_by)
    values (null, target_user_id, role_id_value, 'PLATFORM', true, target_actor_id);
  else
    update public.user_role_assignments set active = true
    where user_id = target_user_id and role_id = role_id_value and organization_id is null;
  end if;

  insert into public.audit_logs (actor_id, action, resource_type, resource_id, request_id, metadata)
  values (target_actor_id, 'platform.admin_created', 'platform_admin', target_user_id::text,
          target_request_id,
          jsonb_build_object('platform', true, 'email', lower(btrim(target_email)),
                             'reason', btrim(target_reason)));
  return jsonb_build_object('user_id', target_user_id);
end;
$$;
revoke all on function public.provision_platform_admin(uuid, text, text, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.provision_platform_admin(uuid, text, text, uuid, text, uuid) to service_role;

-- ---------------------------------------------------------------------------------------
-- Security: sign-in events and lockouts across the platform
-- ---------------------------------------------------------------------------------------

create or replace function public.get_platform_security_page(
  target_action text default null,
  target_from timestamptz default null,
  target_to timestamptz default null,
  cursor_created_at timestamptz default null,
  cursor_id bigint default null,
  target_page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  page_size integer := case when target_page_size in (25, 50, 100) then target_page_size else 25 end;
  privileged_total integer;
  privileged_enrolled integer;
begin
  perform app_private.require_platform_admin();
  if target_action is not null and target_action not like 'security.%' then
    raise exception using errcode = '22023', message = 'INVALID_ACTION_FILTER';
  end if;

  select count(*), count(*) filter (where enrolled)
  into privileged_total, privileged_enrolled
  from (
    select distinct profile_row.id,
      exists (select 1 from auth.mfa_factors factor_row
              where factor_row.user_id = profile_row.id and factor_row.status = 'verified') as enrolled
    from public.profiles profile_row
    join public.user_role_assignments assignment_row
      on assignment_row.user_id = profile_row.id and assignment_row.active
    join public.roles role_row on role_row.id = assignment_row.role_id
    where profile_row.active and profile_row.deleted_at is null
      and (profile_row.mfa_required
           or role_row.role_key in ('super_admin', 'business_owner', 'client_admin',
                                    'system_administrator', 'gm_sales'))
  ) privileged;

  return jsonb_build_object(
    'kpis', jsonb_build_object(
      'platform_admins', (
        select count(*) from public.user_role_assignments assignment_row
        join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'super_admin'
        where assignment_row.organization_id is null and assignment_row.active
      ),
      'privileged_users', privileged_total,
      'privileged_mfa_enrolled', privileged_enrolled,
      'failed_logins_24h', (select count(*) from auth.login_failures where created_at > now() - interval '24 hours' and kind = 'password'),
      'failed_mfa_24h', (select count(*) from auth.login_failures where created_at > now() - interval '24 hours' and kind = 'mfa'),
      'locked_now', (select count(*) from auth.login_lockouts where locked_until > now()),
      -- Several failures for one account from more than one address in a day.
      'suspicious_subjects', (
        select count(*) from (
          select subject from auth.login_failures
          where created_at > now() - interval '24 hours'
          group by subject
          having count(*) >= 5 and count(distinct ip) >= 2
        ) suspicious
      )
    ),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('name', to_char(day, 'DD Mon'),
                                          'value', password_count, 'secondary', mfa_count) order by day)
      from (
        select day::date as day,
          (select count(*) from auth.login_failures f
           where f.kind = 'password' and f.created_at >= day and f.created_at < day + interval '1 day') as password_count,
          (select count(*) from auth.login_failures f
           where f.kind = 'mfa' and f.created_at >= day and f.created_at < day + interval '1 day') as mfa_count
        from generate_series(date_trunc('day', now()) - interval '13 days', date_trunc('day', now()), interval '1 day') day
      ) days
    ), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(row_value order by (row_value ->> 'created_at') desc, (row_value ->> 'id')::bigint desc)
      from (
        select jsonb_build_object(
          'id', audit_row.id,
          'created_at', audit_row.created_at,
          'action', audit_row.action,
          'resource_type', audit_row.resource_type,
          'organization_id', audit_row.organization_id,
          'organization_name', organization_row.name,
          'actor_name', actor.full_name,
          'actor_email', actor.email,
          'risk', case
            when audit_row.action in ('security.login_locked', 'security.role_escalated') then 'HIGH'
            when audit_row.action in ('security.login_failed', 'security.mfa_failed') then 'MEDIUM'
            else 'LOW' end,
          'metadata', audit_row.metadata
        ) as row_value
        from public.audit_logs audit_row
        left join public.organizations organization_row on organization_row.id = audit_row.organization_id
        left join public.profiles actor on actor.id = audit_row.actor_id
        where audit_row.action like 'security.%'
          and (target_action is null or audit_row.action = target_action)
          and (target_from is null or audit_row.created_at >= target_from)
          and (target_to is null or audit_row.created_at < target_to)
          and (cursor_created_at is null
               or (audit_row.created_at, audit_row.id) < (cursor_created_at, cursor_id))
        order by audit_row.created_at desc, audit_row.id desc
        limit page_size + 1
      ) page_rows
    ), '[]'::jsonb),
    'page_size', page_size
  );
end;
$$;
revoke all on function public.get_platform_security_page(text, timestamptz, timestamptz, timestamptz, bigint, integer) from public, anon;
grant execute on function public.get_platform_security_page(text, timestamptz, timestamptz, timestamptz, bigint, integer) to authenticated;

-- ---------------------------------------------------------------------------------------
-- Audit: every dealership and the platform, newest first, keyset on (created_at, id)
-- ---------------------------------------------------------------------------------------

create or replace function public.get_platform_audit_page(
  target_organization_id uuid default null,
  target_scope text default 'ALL',
  target_action text default null,
  target_resource text default null,
  target_actor text default null,
  target_from timestamptz default null,
  target_to timestamptz default null,
  cursor_created_at timestamptz default null,
  cursor_id bigint default null,
  target_page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  page_size integer := case when target_page_size in (25, 50, 100) then target_page_size else 25 end;
  action_value text := nullif(btrim(coalesce(target_action, '')), '');
  resource_value text := nullif(btrim(coalesce(target_resource, '')), '');
  actor_value text := nullif(btrim(coalesce(target_actor, '')), '');
begin
  perform app_private.require_platform_admin();
  if target_scope not in ('ALL', 'PLATFORM', 'DEALERSHIP') then
    raise exception using errcode = '22023', message = 'INVALID_SCOPE_FILTER';
  end if;
  return jsonb_build_object(
    'page_size', page_size,
    'rows', coalesce((
      select jsonb_agg(row_value order by (row_value ->> 'created_at') desc, (row_value ->> 'id')::bigint desc)
      from (
        select jsonb_build_object(
          'id', audit_row.id,
          'created_at', audit_row.created_at,
          'organization_id', audit_row.organization_id,
          'organization_name', organization_row.name,
          'actor_id', audit_row.actor_id,
          'actor_name', coalesce(actor.full_name, case when audit_row.actor_id is null then 'System' end),
          'actor_role', (
            select role_row.name from public.user_role_assignments assignment_row
            join public.roles role_row on role_row.id = assignment_row.role_id
            where assignment_row.user_id = audit_row.actor_id and assignment_row.active
            order by assignment_row.created_at limit 1
          ),
          'action', audit_row.action,
          'resource_type', audit_row.resource_type,
          'resource_id', audit_row.resource_id,
          'support_session_id', audit_row.metadata ->> 'support_session_id',
          'result', case
            when audit_row.action like '%failed%' or audit_row.action like '%denied%'
              or audit_row.action like '%rejected%' then 'FAILURE'
            else 'SUCCESS' end
        ) as row_value
        from public.audit_logs audit_row
        left join public.organizations organization_row on organization_row.id = audit_row.organization_id
        left join public.profiles actor on actor.id = audit_row.actor_id
        where (target_organization_id is null or audit_row.organization_id = target_organization_id)
          and (target_scope = 'ALL'
               or (target_scope = 'PLATFORM' and audit_row.organization_id is null)
               or (target_scope = 'DEALERSHIP' and audit_row.organization_id is not null))
          and (action_value is null or audit_row.action ilike action_value || '%')
          and (resource_value is null or audit_row.resource_type ilike resource_value || '%'
               or audit_row.resource_id = resource_value)
          and (actor_value is null or actor.full_name ilike '%' || actor_value || '%'
               or actor.email ilike '%' || actor_value || '%')
          and (target_from is null or audit_row.created_at >= target_from)
          and (target_to is null or audit_row.created_at < target_to)
          and (cursor_created_at is null
               or (audit_row.created_at, audit_row.id) < (cursor_created_at, cursor_id))
        order by audit_row.created_at desc, audit_row.id desc
        limit page_size + 1
      ) page_rows
    ), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_platform_audit_page(uuid, text, text, text, text, timestamptz, timestamptz, timestamptz, bigint, integer) from public, anon;
grant execute on function public.get_platform_audit_page(uuid, text, text, text, text, timestamptz, timestamptz, timestamptz, bigint, integer) to authenticated;

create or replace function public.get_platform_audit_event(target_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  perform app_private.require_platform_admin();
  select jsonb_build_object(
    'id', audit_row.id,
    'created_at', audit_row.created_at,
    'organization_id', audit_row.organization_id,
    'organization_name', organization_row.name,
    'actor_id', audit_row.actor_id,
    'actor_name', actor.full_name,
    'actor_email', actor.email,
    'action', audit_row.action,
    'resource_type', audit_row.resource_type,
    'resource_id', audit_row.resource_id,
    'branch_id', audit_row.branch_id,
    'request_id', audit_row.request_id,
    'ip_hash', audit_row.ip_hash,
    'metadata', audit_row.metadata,
    'support_request_id', (
      select session_row.request_id from public.support_sessions session_row
      where session_row.id::text = audit_row.metadata ->> 'support_session_id'
    )
  ) into result
  from public.audit_logs audit_row
  left join public.organizations organization_row on organization_row.id = audit_row.organization_id
  left join public.profiles actor on actor.id = audit_row.actor_id
  where audit_row.id = target_id;
  if result is null then
    raise exception using errcode = 'P0002', message = 'AUDIT_EVENT_NOT_FOUND';
  end if;
  return result;
end;
$$;
revoke all on function public.get_platform_audit_event(bigint) from public, anon;
grant execute on function public.get_platform_audit_event(bigint) to authenticated;

-- ---------------------------------------------------------------------------------------
-- Retention: one deletion request with its purge manifest
-- ---------------------------------------------------------------------------------------

create or replace function public.get_platform_retention_detail(target_request_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  request_row public.deletion_requests%rowtype;
begin
  perform app_private.require_platform_admin();
  select * into request_row from public.deletion_requests where id = target_request_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'DELETION_REQUEST_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'request', jsonb_build_object(
      'id', request_row.id,
      'organization_id', request_row.organization_id,
      'organization_name', (select name from public.organizations where id = request_row.organization_id),
      'organization_status', (select status from public.organizations where id = request_row.organization_id),
      'resource_type', request_row.resource_type,
      'status', request_row.status,
      'reason', request_row.reason,
      'created_at', request_row.created_at,
      'purge_after', request_row.purge_after,
      'original_status', request_row.original_status,
      'requested_by', (select full_name from public.profiles where id = request_row.requested_by),
      'approved_by', (select full_name from public.profiles where id = request_row.approved_by),
      'approved_at', request_row.approved_at,
      'legal_hold', request_row.legal_hold,
      'legal_hold_reason', request_row.legal_hold_reason,
      'legal_hold_at', request_row.legal_hold_at,
      'restored_by', (select full_name from public.profiles where id = request_row.restored_by),
      'restored_at', request_row.restored_at
    ),
    'manifests', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', manifest_row.id,
        'status', manifest_row.status,
        'disposition', manifest_row.disposition,
        'planned_objects', manifest_row.planned_object_count,
        'deleted_objects', manifest_row.deleted_object_count,
        'planned_auth_identities', manifest_row.planned_auth_identity_count,
        'deleted_auth_identities', manifest_row.deleted_auth_identity_count,
        'planned_external_connections', manifest_row.planned_external_connection_count,
        'current_table', manifest_row.data_current_table,
        'deleted_row_counts', manifest_row.deleted_row_counts,
        'final_checksum', manifest_row.final_checksum,
        'failed_objects', (
          select count(*) from public.purge_manifest_objects object_row
          where object_row.manifest_id = manifest_row.id and object_row.last_error_code is not null
        )
      ))
      from public.purge_manifests manifest_row
      where manifest_row.deletion_request_id = request_row.id
    ), '[]'::jsonb),
    'jobs', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', job_row.id, 'status', job_row.status, 'attempts', job_row.attempts,
        'started_at', job_row.started_at, 'completed_at', job_row.completed_at,
        'next_attempt_at', job_row.next_attempt_at, 'last_error_code', job_row.last_error_code,
        'created_at', job_row.created_at
      ) order by job_row.created_at desc)
      from public.purge_jobs job_row
      where job_row.deletion_request_id = request_row.id
    ), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', audit_row.id, 'created_at', audit_row.created_at, 'action', audit_row.action,
        'actor_name', coalesce(actor.full_name, 'System')
      ) order by audit_row.created_at)
      from public.audit_logs audit_row
      left join public.profiles actor on actor.id = audit_row.actor_id
      where audit_row.resource_id = request_row.id::text
         or audit_row.metadata ->> 'deletion_request_id' = request_row.id::text
    ), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_platform_retention_detail(uuid) from public, anon;
grant execute on function public.get_platform_retention_detail(uuid) to authenticated;

-- Service only: the email of a platform admin, for a password-reset link, and the audit of
-- that send once crm-api knows whether the mail went out.
create or replace function public.platform_admin_contact(target_actor_id uuid, target_user_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if not exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'super_admin'
    join public.profiles actor on actor.id = assignment_row.user_id and actor.active
    where assignment_row.user_id = target_actor_id and assignment_row.organization_id is null
      and assignment_row.active
  ) then
    raise exception using errcode = '42501', message = 'PLATFORM_ADMIN_REQUIRED';
  end if;
  select jsonb_build_object('email', profile_row.email, 'active', profile_row.active)
  into result
  from public.profiles profile_row
  where profile_row.id = target_user_id
    and profile_row.organization_id is null
    and exists (
      select 1 from public.user_role_assignments assignment_row
      join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'super_admin'
      where assignment_row.user_id = profile_row.id and assignment_row.organization_id is null
    );
  if result is null then
    raise exception using errcode = 'P0002', message = 'PLATFORM_ADMIN_NOT_FOUND';
  end if;
  return result;
end;
$$;
revoke all on function public.platform_admin_contact(uuid, uuid) from public, anon, authenticated;
grant execute on function public.platform_admin_contact(uuid, uuid) to service_role;

create or replace function public.platform_record_admin_reset(
  target_actor_id uuid,
  target_user_id uuid,
  target_result text,
  target_request_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if target_result not in ('SENT', 'FAILED') then
    raise exception using errcode = '22023', message = 'INVALID_RESULT';
  end if;
  insert into public.audit_logs (actor_id, action, resource_type, resource_id, request_id, metadata)
  values (target_actor_id, 'platform.admin_password_reset', 'platform_admin', target_user_id::text,
          target_request_id, jsonb_build_object('platform', true, 'result', target_result));
end;
$$;
revoke all on function public.platform_record_admin_reset(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.platform_record_admin_reset(uuid, uuid, text, uuid) to service_role;
