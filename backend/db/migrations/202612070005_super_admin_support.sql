-- Super Admin, phase 5: support sessions done properly.
--
-- 1. A support window that runs out reopens the dealership at once. Until now the tenant
--    stayed in SUPPORT_MAINTENANCE until the worker's next minute, so staff saw the
--    maintenance screen for up to a minute after the window closed.
-- 2. Every audit row a Super Admin writes inside a dealership during a session carries
--    metadata.support_session_id, set centrally by a trigger, so the session detail can
--    list exactly what support did.
-- 3. Read models: the session detail (request, window, every action), the owner's control
--    screen, and the Super Admin's own active sessions for the banner.
--
-- Hot functions are patched from their live definition, never re-emitted. Each patch
-- asserts it found its anchor and is a no-op when already applied.

-- 1a. RLS: a maintenance tenant whose window has ended counts as active for its own staff.
do $patch$
declare
  definition text := pg_get_functiondef('app_private.can_access_organization(uuid)'::regprocedure);
  anchor text := $a$          and organization_row.status = 'ACTIVE'
          and organization_row.deleted_at is null$a$;
  replacement text := $r$          and (
            organization_row.status = 'ACTIVE'
            or (
              organization_row.status = 'SUPPORT_MAINTENANCE'
              and not app_private.support_window_open(organization_row.id)
            )
          )
          and organization_row.deleted_at is null$r$;
begin
  -- Helper first, so the patched body compiles.
  create or replace function app_private.support_window_open(target_organization_id uuid)
  returns boolean
  language sql
  stable
  security definer
  set search_path = ''
  as $f$
    select exists (
      select 1
      from public.support_sessions session_row
      where session_row.organization_id = target_organization_id
        and session_row.ended_at is null
        and session_row.expires_at > now()
    );
  $f$;
  revoke all on function app_private.support_window_open(uuid) from public;
  grant execute on function app_private.support_window_open(uuid) to authenticated, service_role;

  if position('support_window_open' in definition) > 0 then
    return;
  end if;
  if position(anchor in definition) = 0 then
    raise exception 'can_access_organization anchor not found';
  end if;
  execute replace(definition, anchor, replacement);
end;
$patch$;

-- 1b. Access decision: same rule, so the maintenance screen lifts with the window.
do $patch$
declare
  definition text := pg_get_functiondef('app_private.get_access_context_with_legacy_policy()'::regprocedure);
  anchor text := $a$  if organization_row.status = 'SUPPORT_MAINTENANCE' then
    support_controller := app_private.is_tenant_support_controller(organization_row.id);$a$;
  replacement text := $r$  if organization_row.status = 'SUPPORT_MAINTENANCE'
     and app_private.support_window_open(organization_row.id) then
    support_controller := app_private.is_tenant_support_controller(organization_row.id);$r$;
  locked_anchor text := $a$  elsif organization_row.status <> 'ACTIVE' then$a$;
  locked_replacement text := $r$  elsif organization_row.status not in ('ACTIVE', 'SUPPORT_MAINTENANCE') then$r$;
begin
  if position('support_window_open' in definition) > 0 then
    return;
  end if;
  if position(anchor in definition) = 0 or position(locked_anchor in definition) = 0 then
    raise exception 'get_access_context_with_legacy_policy anchor not found';
  end if;
  execute replace(replace(definition, anchor, replacement), locked_anchor, locked_replacement);
end;
$patch$;

-- 2. Tag support actions. Runs before insert, so the immutable-row trigger is untouched.
create index if not exists support_sessions_open_requester_idx
  on public.support_sessions (organization_id, requester_id)
  where ended_at is null;

create or replace function app_private.tag_support_audit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  session_id uuid;
begin
  if new.organization_id is null
     or new.actor_id is null
     or new.metadata ? 'support_session_id' then
    return new;
  end if;
  select session_row.id into session_id
  from public.support_sessions session_row
  where session_row.organization_id = new.organization_id
    and session_row.requester_id = new.actor_id
    and session_row.ended_at is null
    and session_row.expires_at > now()
  limit 1;
  if session_id is not null then
    new.metadata := new.metadata || jsonb_build_object('support_session_id', session_id);
  end if;
  return new;
end;
$$;

drop trigger if exists audit_logs_tag_support on public.audit_logs;
create trigger audit_logs_tag_support
  before insert on public.audit_logs
  for each row execute function app_private.tag_support_audit();

create index if not exists audit_logs_support_session_idx
  on public.audit_logs ((metadata ->> 'support_session_id'), created_at)
  where metadata ? 'support_session_id';

-- 3a. Session detail: request, window, people and every action. Platform admins and the
--     dealership's own support controllers may read it.
create or replace function public.get_support_session_detail(target_request_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  request_row public.support_access_requests%rowtype;
  session_row public.support_sessions%rowtype;
  platform_viewer boolean;
begin
  select * into request_row from public.support_access_requests where id = target_request_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'SUPPORT_REQUEST_NOT_FOUND';
  end if;
  platform_viewer := app_private.is_platform_admin() and app_private.mfa_policy_satisfied(null);
  if not (platform_viewer or app_private.is_tenant_support_controller(request_row.organization_id)) then
    raise exception using errcode = '42501', message = 'SUPPORT_DETAIL_DENIED';
  end if;
  select * into session_row from public.support_sessions where request_id = request_row.id;

  return jsonb_build_object(
    'viewer', case when platform_viewer then 'PLATFORM' else 'TENANT' end,
    'request', jsonb_build_object(
      'id', request_row.id,
      'organization_id', request_row.organization_id,
      'organization_name', (select name from public.organizations where id = request_row.organization_id),
      'purpose', request_row.purpose,
      'permissions', coalesce(
        case jsonb_typeof(request_row.capability_scope)
          when 'array' then request_row.capability_scope
          else request_row.capability_scope -> 'permissions'
        end, '[]'::jsonb),
      'duration_minutes', coalesce((request_row.capability_scope ->> 'duration_minutes')::int, null),
      'status', request_row.status,
      'created_at', request_row.created_at,
      'decided_at', request_row.decided_at,
      'requested_by', (select jsonb_build_object('id', id, 'name', full_name, 'email', email)
                       from public.profiles where id = request_row.requested_by),
      'approved_by', (select jsonb_build_object('id', id, 'name', full_name, 'email', email)
                      from public.profiles where id = request_row.approved_by)
    ),
    'session', case when session_row.id is null then null else jsonb_build_object(
      'id', session_row.id,
      'starts_at', session_row.starts_at,
      'expires_at', session_row.expires_at,
      'ended_at', session_row.ended_at,
      'termination_reason', session_row.termination_reason,
      'live', session_row.ended_at is null and session_row.expires_at > now()
    ) end,
    'events', coalesce((
      select jsonb_agg(event order by (event ->> 'created_at'), (event ->> 'id')::bigint)
      from (
        select jsonb_build_object(
          'id', audit_row.id,
          'created_at', audit_row.created_at,
          'action', audit_row.action,
          'resource_type', audit_row.resource_type,
          'resource_id', audit_row.resource_id,
          'actor_name', coalesce(actor.full_name, case when audit_row.actor_id is null then 'System' else 'Unknown user' end),
          'metadata', audit_row.metadata - 'support_session_id',
          'support_action', audit_row.metadata ? 'support_session_id',
          'ip_hash', case when platform_viewer then audit_row.ip_hash else null end
        ) as event
        from public.audit_logs audit_row
        left join public.profiles actor on actor.id = audit_row.actor_id
        where audit_row.organization_id = request_row.organization_id
          and (
            (audit_row.resource_type = 'support_access_request' and audit_row.resource_id = request_row.id::text)
            or (session_row.id is not null and audit_row.resource_type = 'support_session'
                and audit_row.resource_id = session_row.id::text)
            or (session_row.id is not null and audit_row.metadata ->> 'support_session_id' = session_row.id::text)
          )
        order by audit_row.created_at, audit_row.id
        limit 500
      ) events
    ), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_support_session_detail(uuid) from public, anon;
grant execute on function public.get_support_session_detail(uuid) to authenticated;

-- 3b. The owner/admin control screen while their dealership is in a support window.
create or replace function public.get_support_control()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization_id_value uuid;
  session_row public.support_sessions%rowtype;
begin
  select organization_id into organization_id_value from public.profiles where id = auth.uid();
  if organization_id_value is null
     or not app_private.is_tenant_support_controller(organization_id_value) then
    raise exception using errcode = '42501', message = 'SUPPORT_CONTROL_DENIED';
  end if;
  select * into session_row
  from public.support_sessions
  where organization_id = organization_id_value
    and ended_at is null
    and expires_at > now()
  limit 1;
  if not found then
    return jsonb_build_object('session', null);
  end if;
  return jsonb_build_object(
    'session', jsonb_build_object(
      'id', session_row.id,
      'request_id', session_row.request_id,
      'organization_name', (select name from public.organizations where id = organization_id_value),
      'purpose', session_row.purpose,
      'permissions', coalesce(
        case jsonb_typeof(session_row.capability_scope)
          when 'array' then session_row.capability_scope
          else session_row.capability_scope -> 'permissions'
        end, '[]'::jsonb),
      'starts_at', session_row.starts_at,
      'expires_at', session_row.expires_at,
      'requested_by', (select full_name from public.profiles where id = session_row.requester_id),
      'approved_by', (select full_name from public.profiles where id = session_row.approver_id)
    ),
    'recent_actions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', audit_row.id, 'created_at', audit_row.created_at,
        'action', audit_row.action, 'resource_type', audit_row.resource_type
      ) order by audit_row.created_at desc)
      from (
        select * from public.audit_logs
        where organization_id = organization_id_value
          and metadata ->> 'support_session_id' = session_row.id::text
        order by created_at desc
        limit 20
      ) audit_row
    ), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_support_control() from public, anon;
grant execute on function public.get_support_control() to authenticated;

-- 3c. The Super Admin's own open windows, for the banner.
create or replace function public.get_my_active_support_sessions()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not (app_private.is_platform_admin() and app_private.mfa_policy_satisfied(null)) then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'session_id', session_row.id,
      'request_id', session_row.request_id,
      'organization_id', session_row.organization_id,
      'organization_name', organization_row.name,
      'expires_at', session_row.expires_at
    ) order by session_row.expires_at)
    from public.support_sessions session_row
    join public.organizations organization_row on organization_row.id = session_row.organization_id
    where session_row.requester_id = auth.uid()
      and session_row.ended_at is null
      and session_row.expires_at > now()
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_my_active_support_sessions() from public, anon;
grant execute on function public.get_my_active_support_sessions() to authenticated;

-- 4. Who to email when a support request arrives: the dealership's active, organization-wide
--    Business Owners and Client Admins that can approve support. Service only.
create or replace function public.list_support_approver_contacts(target_organization_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  return coalesce((
    select jsonb_agg(distinct jsonb_build_object(
      'email', profile_row.email, 'name', profile_row.full_name, 'role_key', role_row.role_key
    ))
    from public.profiles profile_row
    join public.user_role_assignments assignment_row
      on assignment_row.user_id = profile_row.id
     and assignment_row.organization_id = profile_row.organization_id
     and assignment_row.active
     and assignment_row.data_scope in ('ORGANIZATION', 'ALL_BRANCHES')
    join public.roles role_row
      on role_row.id = assignment_row.role_id
     and role_row.organization_id = assignment_row.organization_id
     and role_row.role_key in ('business_owner', 'client_admin')
    join public.role_permissions role_permission_row on role_permission_row.role_id = role_row.id
    join public.permissions permission_row
      on permission_row.id = role_permission_row.permission_id
     and permission_row.permission_key = 'support.approve'
    where profile_row.organization_id = target_organization_id
      and profile_row.active
      and profile_row.deleted_at is null
      and profile_row.email is not null
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.list_support_approver_contacts(uuid) from public, anon, authenticated;
grant execute on function public.list_support_approver_contacts(uuid) to service_role;
