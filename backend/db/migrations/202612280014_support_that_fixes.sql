-- Support that can fix things. Inside an accepted support session the Super Admin works in the
-- dealership's own settings pages, but only through crm-api's support gate:
--   * the request names areas ("Branches", "Teams and lead sharing"), not permission keys;
--   * every call names the session and the area, and `enter_support_call` checks both again;
--   * a function outside the area's list is refused, and so is anything after the hour is over;
--   * every change is written to the dealership's audit log by the gate itself.
-- Outside the gate an open session now gives nothing at all, so a forgotten one opens no doors.
-- No area can read or replace a password, an authenticator code or a provider key.

create table app_private.support_areas (
  area text primary key check (area ~ '^[a-z_]{3,30}$'),
  position smallint not null,
  label text not null,
  help text not null,
  permissions text[] not null,
  functions text[] not null
);
revoke all on app_private.support_areas from public, anon, authenticated;

insert into app_private.support_areas (area, position, label, help, permissions, functions) values
  ('branches', 1, 'Branches', 'Add or correct a branch: address, phone, hours and status.', array['branch.manage'],
    array['get_branch_administration_page', 'create_branch', 'update_branch']),
  ('teams', 2, 'Teams and lead sharing', 'Teams, who is in them, how leads are shared, working hours and holidays.', array['team.manage', 'branch.manage'],
    array['get_team_administration_page', 'get_team_administration_options', 'get_branch_administration_page', 'create_team', 'update_team', 'set_team_member',
      'get_lead_alert_settings', 'update_lead_alert_settings', 'update_lead_sla_minutes', 'get_lead_routing', 'save_lead_routing_rule', 'delete_lead_routing_rule',
      'move_lead_routing_rule', 'set_branch_default_team', 'test_lead_routing', 'route_leads_without_team', 'get_working_time', 'set_sla_open_hours_only',
      'add_branch_holiday', 'remove_branch_holiday']),
  ('lists', 3, 'Car models and lists', 'Car models, variants and prices, call outcomes, reasons and lead sources.', array['integration.manage', 'role.manage', 'team.manage'],
    array['get_master_data_workspace', 'set_master_data_active', 'save_vehicle_master', 'set_variant_pricing', 'upsert_master_model', 'upsert_master_variant',
      'get_call_outcomes', 'save_call_outcomes', 'get_crm_lists', 'save_crm_list', 'get_lead_source_settings', 'set_lead_source_active',
      'get_master_data_request_page', 'decide_master_data_request']),
  ('custom_fields', 4, 'Custom fields', 'The dealership''s own fields on leads, bookings and cases.', array['role.manage'],
    array['get_custom_field_administration_page', 'create_custom_field_definition', 'set_custom_field_active', 'set_customer_date_reminder',
      'apply_customer_field_template', 'update_custom_field_definition', 'move_custom_field_definition']),
  ('automation', 5, 'Automation rules', 'Rules that create follow-ups, tasks and alerts.', array['integration.manage'],
    array['get_admin_automations', 'get_admin_automation', 'save_admin_automation', 'set_admin_automation_state', 'test_admin_automation']),
  ('health', 6, 'Connection health', 'See which connections fail and try failed leads and messages again. Keys stay hidden.', array['integration.view', 'integration.manage'],
    array['get_system_administrator_health_workspace', 'get_tenant_system_health_extras', 'get_tenant_provider_event_issues',
      'retry_tenant_provider_events', 'ignore_tenant_provider_event', 'get_whatsapp_latency']);

do $$
declare missing text;
begin
  select string_agg(f, ', ') into missing from app_private.support_areas a, unnest(a.functions) f
  where not exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = f);
  if missing is not null then raise exception 'support area names unknown functions: %', missing; end if;
end $$;

-- ------------------------------------------------------------------ the gate
-- Set only by `enter_support_call`, for one transaction.
create function app_private.support_call_session() returns uuid
language sql stable set search_path to '' as $$ select nullif(current_setting('app.support_session', true), '')::uuid $$;
grant execute on function app_private.support_call_session() to authenticated, service_role;

create function app_private.support_call_organization() returns uuid
language sql stable set search_path to '' as $$ select nullif(current_setting('app.support_organization', true), '')::uuid $$;
grant execute on function app_private.support_call_organization() to authenticated, service_role;

-- An open session counts only inside a call that came through the gate for that same session.
select app_private.patch_function('app_private.has_active_approved_support_session(uuid)',
  'select app_private.is_platform_admin()', 'select app_private.support_call_session() is not null and app_private.is_platform_admin()',
  'where session_row.organization_id = target_organization_id', 'where session_row.id = app_private.support_call_session() and session_row.organization_id = target_organization_id');

create or replace function app_private.support_session_allows_permission(target_organization_id uuid, target_permission text)
returns boolean language plpgsql stable security definer set search_path to '' as $$
declare area_key text := nullif(current_setting('app.support_area', true), '');
begin
  if area_key is null or not app_private.has_active_approved_support_session(target_organization_id) then return false; end if;
  return exists (
    select 1 from app_private.support_areas a
    join public.support_sessions s on s.id = app_private.support_call_session()
    where a.area = area_key and target_permission = any (a.permissions)
      and s.capability_scope -> 'permissions' ? ('area:' || a.area));
end $$;

create function public.enter_support_call(target_session_id uuid, target_area text, target_function text)
returns void language plpgsql security definer set search_path to '' as $$
declare s public.support_sessions%rowtype; is_change boolean;
begin
  if auth.uid() is null or not app_private.is_platform_admin() or not app_private.mfa_policy_satisfied(null) then
    raise exception using errcode = '42501', message = 'SUPPORT_CALL_DENIED';
  end if;
  select * into s from public.support_sessions
  where id = target_session_id and requester_id = auth.uid() and ended_at is null and starts_at <= now() and expires_at > now();
  if not found then raise exception using errcode = '42501', message = 'SUPPORT_SESSION_OVER'; end if;
  if not coalesce(s.capability_scope -> 'permissions' ? ('area:' || target_area), false) then
    raise exception using errcode = '42501', message = 'SUPPORT_AREA_NOT_ACCEPTED';
  end if;
  if not exists (select 1 from app_private.support_areas a where a.area = target_area and target_function = any (a.functions)) then
    raise exception using errcode = '42501', message = 'SUPPORT_CALL_NOT_ALLOWED';
  end if;
  perform set_config('app.support_session', s.id::text, true), set_config('app.support_organization', s.organization_id::text, true), set_config('app.support_area', target_area, true);
  -- The approver may have been disabled or lost the right to approve since they accepted.
  if not app_private.has_active_approved_support_session(s.organization_id) then
    raise exception using errcode = '42501', message = 'SUPPORT_SESSION_OVER';
  end if;
  select bool_or(p.provolatile = 'v') into is_change from pg_catalog.pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.proname = target_function;
  if is_change then
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
    values (s.organization_id, auth.uid(), 'support.changed', 'support_session', s.id::text,
      jsonb_build_object('area', target_area, 'change', target_function, 'support_session_id', s.id));
  end if;
end $$;
revoke all on function public.enter_support_call(uuid, text, text) from public, anon;
grant execute on function public.enter_support_call(uuid, text, text) to authenticated;

-- ------------------------------------------------------------------ which dealership a call is about
select app_private.patch_function('app_private.current_tenant_organization()',
  'begin return (', 'begin
  if app_private.support_call_organization() is not null then return app_private.support_call_organization(); end if;
  return (');

select app_private.patch_function('app_private.caller_tenant_admin_org(text[])',
  'if caller_org is null then', 'caller_org := coalesce(app_private.support_call_organization(), caller_org);
  if caller_org is null then');

select app_private.patch_function('public.get_system_administrator_health_workspace()',
  'if auth.uid() is null
    or actor_organization_id is null', 'actor_organization_id := coalesce(app_private.support_call_organization(), actor_organization_id);
  if auth.uid() is null
    or actor_organization_id is null',
  'or not exists (
      select 1
      from public.user_role_assignments assignment_row', 'or app_private.support_call_organization() is null and not exists (
      select 1
      from public.user_role_assignments assignment_row');

-- Putting people in a team is part of "Teams"; every function that changes the person is outside it.
select app_private.patch_function('app_private.actor_can_administer_user(uuid,uuid)',
  'select target_organization_id = app_private.current_tenant_organization()
    and app_private.can_administer_tenant_user(', 'select target_organization_id = app_private.current_tenant_organization()
    and (app_private.support_session_allows_permission(target_organization_id, ''team.manage'')
      and exists (select 1 from public.profiles p where p.id = target_user_id and p.organization_id = target_organization_id and p.deleted_at is null)
      or app_private.can_administer_tenant_user(',
  '''USER_ADMIN''
    ));', '''USER_ADMIN''
    )));');

-- ------------------------------------------------------------------ asking, by area
create or replace function public.list_support_capabilities()
returns table(permission_key text, module text, description text)
language plpgsql stable security definer set search_path to '' as $$
begin
  if not app_private.is_platform_admin() or not app_private.mfa_policy_satisfied(null) then
    raise exception using errcode = '42501', message = 'PLATFORM_MFA_REQUIRED';
  end if;
  return query select 'area:' || a.area, a.label, a.help from app_private.support_areas a order by a.position;
end $$;

select app_private.patch_function('public.request_support_session(uuid,text,text[],integer)',
  'if normalized_capabilities && array[''support.approve'']::text[]
    or exists (', 'if exists (',
  'left join public.permissions permission_row
        on permission_row.permission_key = capability
      where permission_row.id is null', 'left join app_private.support_areas area_row
        on ''area:'' || area_row.area = capability
      where area_row.area is null');

create function public.get_support_workspace_access(target_request_id uuid)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare s public.support_sessions%rowtype;
begin
  if not app_private.is_platform_admin() or not app_private.mfa_policy_satisfied(null) then
    raise exception using errcode = '42501', message = 'PLATFORM_MFA_REQUIRED';
  end if;
  select * into s from public.support_sessions where request_id = target_request_id and requester_id = auth.uid() and ended_at is null and expires_at > now();
  if not found then return jsonb_build_object('session', null, 'areas', '[]'::jsonb); end if;
  return jsonb_build_object(
    'session', jsonb_build_object('id', s.id, 'organization_id', s.organization_id, 'expires_at', s.expires_at,
      'organization_name', (select name from public.organizations where id = s.organization_id)),
    'areas', coalesce((select jsonb_agg(jsonb_build_object('area', a.area, 'label', a.label, 'help', a.help, 'permissions', a.permissions, 'functions', a.functions) order by a.position)
      from app_private.support_areas a where s.capability_scope -> 'permissions' ? ('area:' || a.area)), '[]'));
end $$;
revoke all on function public.get_support_workspace_access(uuid) from public, anon;
grant execute on function public.get_support_workspace_access(uuid) to authenticated;

-- ------------------------------------------------------------------ fixes to this release
-- The review page opens a submission, not a dealership; the alert opens the list instead.
select app_private.patch_function('app_private.current_platform_problems()', '''/super-admin/onboarding-reviews/'' || o.id', '''/super-admin/onboarding-reviews''');
update public.platform_incidents set href = '/super-admin/onboarding-reviews' where href like '/super-admin/onboarding-reviews/%';

-- Module use starts counting at the release; the last 30 days are filled in once.
do $$
declare claims text := current_setting('request.jwt.claims', true);
begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  perform public.record_module_usage(app_private.india_today() - 30, app_private.india_today());
  perform set_config('request.jwt.claims', coalesce(claims, ''), true);
end $$;

notify pgrst, 'reload schema';
