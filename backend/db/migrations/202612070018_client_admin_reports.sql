-- Client Admin, phase 6: administration reports (§54.6 §58).
--
-- New export kinds on the existing background export queue (request_report_export ->
-- crm-worker -> Tigris -> short-lived download link). Each covers the last 30 days and
-- honours the export's branch. Each also needs the permission behind its data, on top of
-- report.export:
--   USER_ACTIVITY, USER_DISTRIBUTION, LOGIN_SECURITY, BRANCH_USAGE, ASSIGNMENT_HEALTH,
--   MODULE_USAGE                       user.manage
--   INTEGRATION_HEALTH, INTEGRATION_ERRORS   integration.view or integration.manage
--   AI_USAGE                           credit.view
--   AUDIT_EXPORT                       audit.view (at most 10 000 rows)

alter table public.report_exports drop constraint if exists report_exports_report_key_check;
alter table public.report_exports add constraint report_exports_report_key_check check (
  report_key = any (array[
    'LEADS', 'CALLS', 'APPOINTMENTS', 'SALES', 'INVENTORY', 'MARKETING',
    'USER_ACTIVITY', 'USER_DISTRIBUTION', 'LOGIN_SECURITY', 'BRANCH_USAGE', 'ASSIGNMENT_HEALTH',
    'MODULE_USAGE', 'INTEGRATION_HEALTH', 'INTEGRATION_ERRORS', 'AI_USAGE', 'AUDIT_EXPORT'
  ])
);

-- The permission an administration report needs; null for the original sales exports.
create or replace function app_private.admin_report_permission(target_report_key text)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select case target_report_key
    when 'USER_ACTIVITY' then array['user.manage']
    when 'USER_DISTRIBUTION' then array['user.manage']
    when 'LOGIN_SECURITY' then array['user.manage']
    when 'BRANCH_USAGE' then array['user.manage']
    when 'ASSIGNMENT_HEALTH' then array['user.manage']
    when 'MODULE_USAGE' then array['user.manage']
    when 'INTEGRATION_HEALTH' then array['integration.view', 'integration.manage']
    when 'INTEGRATION_ERRORS' then array['integration.view', 'integration.manage']
    when 'AI_USAGE' then array['credit.view']
    when 'AUDIT_EXPORT' then array['audit.view']
  end;
$$;

do $patch$
declare
  definition text := pg_get_functiondef('public.request_report_export(text,uuid,uuid,text)'::regprocedure);
  key_anchor text := $a$  if normalized_key not in ('LEADS', 'CALLS', 'APPOINTMENTS', 'SALES', 'INVENTORY', 'MARKETING') then$a$;
  permission_anchor text := $a$    raise exception using errcode = '42501', message = 'REPORT_EXPORT_PERMISSION_REQUIRED';
  end if;$a$;
begin
  if position('admin_report_permission' in definition) > 0 then
    return;
  end if;
  if position(key_anchor in definition) = 0 or position(permission_anchor in definition) = 0 then
    raise exception 'request_report_export anchor not found';
  end if;
  definition := replace(definition, key_anchor,
    $r$  if normalized_key not in ('LEADS', 'CALLS', 'APPOINTMENTS', 'SALES', 'INVENTORY', 'MARKETING',
      'USER_ACTIVITY', 'USER_DISTRIBUTION', 'LOGIN_SECURITY', 'BRANCH_USAGE', 'ASSIGNMENT_HEALTH',
      'MODULE_USAGE', 'INTEGRATION_HEALTH', 'INTEGRATION_ERRORS', 'AI_USAGE', 'AUDIT_EXPORT') then$r$);
  definition := replace(definition, permission_anchor,
    $r$    raise exception using errcode = '42501', message = 'REPORT_EXPORT_PERMISSION_REQUIRED';
  end if;
  if app_private.admin_report_permission(normalized_key) is not null and not exists (
    select 1 from unnest(app_private.admin_report_permission(normalized_key)) needed(permission_key)
    where app_private.has_permission(current_organization_id, needed.permission_key)
  ) then
    raise exception using errcode = '42501', message = 'REPORT_EXPORT_PERMISSION_REQUIRED';
  end if;$r$);
  execute definition;
end;
$patch$;

-- One administration report's rows, for get_report_export_payload.
create or replace function app_private.admin_report_rows(
  target_report_key text,
  target_organization_id uuid,
  target_branch_id uuid
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  since timestamptz := now() - interval '30 days';
  result jsonb;
begin
  if target_report_key = 'USER_ACTIVITY' then
    select coalesce(jsonb_agg(row_data order by row_data ->> 'user'), '[]'::jsonb) into result
    from (
      select jsonb_build_object(
        'user', profile_row.full_name,
        'email', profile_row.email,
        'role', app_private.audit_actor_role(profile_row.id),
        'active', profile_row.active,
        'last_sign_in_at', user_row.last_sign_in_at,
        'actions_30_days', (
          select count(*) from public.audit_logs audit_row
          where audit_row.organization_id = target_organization_id
            and audit_row.actor_id = profile_row.id and audit_row.created_at >= since
        )
      ) as row_data
      from public.profiles profile_row
      join auth.users user_row on user_row.id = profile_row.id
      where profile_row.organization_id = target_organization_id
        and profile_row.deleted_at is null
        and (target_branch_id is null or exists (
          select 1 from public.user_branch_access access_row
          where access_row.user_id = profile_row.id and access_row.branch_id = target_branch_id
            and access_row.active))
    ) rows;
  elsif target_report_key = 'USER_DISTRIBUTION' then
    select coalesce(jsonb_agg(jsonb_build_object('role', role_name, 'branch', branch_name,
      'active_users', active_users, 'inactive_users', inactive_users)
      order by branch_name, role_name), '[]'::jsonb) into result
    from (
      select role_row.name as role_name, coalesce(branch_row.name, 'All branches') as branch_name,
        count(distinct profile_row.id) filter (where profile_row.active) as active_users,
        count(distinct profile_row.id) filter (where not profile_row.active) as inactive_users
      from public.user_role_assignments assignment_row
      join public.roles role_row on role_row.id = assignment_row.role_id
      join public.profiles profile_row on profile_row.id = assignment_row.user_id
        and profile_row.deleted_at is null
      left join public.user_branch_access access_row on access_row.user_id = profile_row.id
        and access_row.active
      left join public.branches branch_row on branch_row.id = access_row.branch_id
      where assignment_row.organization_id = target_organization_id
        and assignment_row.active
        and role_row.role_key <> 'super_admin'
        and (target_branch_id is null or access_row.branch_id = target_branch_id)
      group by 1, 2
    ) rows;
  elsif target_report_key = 'LOGIN_SECURITY' then
    select coalesce(jsonb_agg(jsonb_build_object('date', day, 'event', action, 'count', events)
      order by day desc, action), '[]'::jsonb) into result
    from (
      select timezone('Asia/Kolkata', audit_row.created_at)::date as day, audit_row.action,
        count(*) as events
      from public.audit_logs audit_row
      where audit_row.organization_id = target_organization_id
        and audit_row.created_at >= since
        and (audit_row.action like 'security.%' or audit_row.action like 'auth.%'
          or audit_row.action like 'tenant_user.%')
        and (target_branch_id is null or audit_row.branch_id = target_branch_id)
      group by 1, 2
    ) rows;
  elsif target_report_key = 'BRANCH_USAGE' then
    select coalesce(jsonb_agg(jsonb_build_object(
      'branch', branch_row.name,
      'active', branch_row.active,
      'users', (select count(distinct access_row.user_id) from public.user_branch_access access_row
        where access_row.branch_id = branch_row.id and access_row.active),
      'leads_30_days', (select count(*) from public.leads lead_row
        where lead_row.organization_id = target_organization_id and lead_row.branch_id = branch_row.id
          and lead_row.deleted_at is null and lead_row.created_at >= since),
      'calls_30_days', (select count(*) from public.calls call_row
        where call_row.organization_id = target_organization_id and call_row.branch_id = branch_row.id
          and call_row.created_at >= since),
      'bookings_30_days', (select count(*) from public.bookings booking_row
        where booking_row.organization_id = target_organization_id and booking_row.branch_id = branch_row.id
          and booking_row.deleted_at is null and booking_row.created_at >= since)
    ) order by branch_row.name), '[]'::jsonb) into result
    from public.branches branch_row
    where branch_row.organization_id = target_organization_id
      and branch_row.deleted_at is null
      and (target_branch_id is null or branch_row.id = target_branch_id);
  elsif target_report_key = 'ASSIGNMENT_HEALTH' then
    select coalesce(jsonb_agg(jsonb_build_object(
      'branch', branch_row.name,
      'team', team_row.name,
      'fresh_lead_mode', team_row.fresh_assignment_mode,
      'qualified_lead_mode', team_row.qualified_assignment_mode,
      'active_members', (select count(*) from public.team_members member_row
        where member_row.team_id = team_row.id and member_row.active),
      'open_leads', (select count(*) from public.leads lead_row
        where lead_row.organization_id = target_organization_id and lead_row.team_id = team_row.id
          and lead_row.deleted_at is null and lead_row.lifecycle_status <> 'Lost'),
      'unassigned_over_1_hour', (select count(*) from public.leads lead_row
        where lead_row.organization_id = target_organization_id and lead_row.team_id = team_row.id
          and lead_row.deleted_at is null and lead_row.assigned_user_id is null
          and lead_row.lifecycle_status <> 'Lost' and lead_row.created_at < now() - interval '1 hour')
    ) order by branch_row.name, team_row.name), '[]'::jsonb) into result
    from public.teams team_row
    join public.branches branch_row on branch_row.id = team_row.branch_id
    where team_row.organization_id = target_organization_id
      and team_row.active
      and (target_branch_id is null or team_row.branch_id = target_branch_id);
  elsif target_report_key = 'MODULE_USAGE' then
    select coalesce(jsonb_agg(jsonb_build_object(
      'module', module_row.name,
      'status', case
        when entitlement_row.id is null then 'NOT_CONFIGURED'
        when not entitlement_row.enabled then 'DISABLED'
        when entitlement_row.tenant_disabled then 'TURNED_OFF'
        else 'ENABLED' end,
      'valid_until', entitlement_row.valid_until,
      'usage_30_days', coalesce((select sum(usage_row.quantity) from public.module_usage usage_row
        where usage_row.organization_id = target_organization_id and usage_row.module_id = module_row.id
          and usage_row.usage_date >= current_date - 29), 0)
    ) order by module_row.name), '[]'::jsonb) into result
    from public.modules module_row
    left join public.organization_module_entitlements entitlement_row
      on entitlement_row.organization_id = target_organization_id
     and entitlement_row.module_id = module_row.id
    where module_row.active;
  elsif target_report_key = 'INTEGRATION_HEALTH' then
    select coalesce(jsonb_agg(jsonb_build_object(
      'provider', connection_row.provider_key,
      'connection', connection_row.display_name,
      'status', connection_row.status,
      'last_sync_at', connection_row.last_sync_at,
      'last_error_code', connection_row.last_error_code,
      'events_30_days', (select count(*) from public.provider_events event_row
        where event_row.connected_account_id = connection_row.id and event_row.received_at >= since),
      'failed_30_days', (select count(*) from public.provider_events event_row
        where event_row.connected_account_id = connection_row.id and event_row.received_at >= since
          and event_row.status in ('FAILED', 'UNMAPPED'))
    ) order by connection_row.provider_key, connection_row.display_name), '[]'::jsonb) into result
    from public.connected_accounts connection_row
    where connection_row.organization_id = target_organization_id
      and connection_row.deleted_at is null;
  elsif target_report_key = 'INTEGRATION_ERRORS' then
    select coalesce(jsonb_agg(row_data order by row_data ->> 'received_at' desc), '[]'::jsonb) into result
    from (
      select jsonb_build_object(
        'received_at', event_row.received_at,
        'provider', connection_row.provider_key,
        'connection', connection_row.display_name,
        'event_type', event_row.event_type,
        'status', event_row.status,
        'error_code', event_row.safe_error_code,
        'attempts', event_row.attempt_count
      ) as row_data
      from public.provider_events event_row
      left join public.connected_accounts connection_row on connection_row.id = event_row.connected_account_id
      where event_row.organization_id = target_organization_id
        and event_row.received_at >= since
        and event_row.status in ('FAILED', 'UNMAPPED')
      order by event_row.received_at desc
      limit 5000
    ) rows;
  elsif target_report_key = 'AI_USAGE' then
    select coalesce(jsonb_agg(jsonb_build_object('date', day, 'feature', feature,
      'credits_used', credits) order by day desc, feature), '[]'::jsonb) into result
    from (
      select timezone('Asia/Kolkata', ledger_row.created_at)::date as day,
        coalesce(nullif(ledger_row.feature, ''), 'Unspecified') as feature,
        sum(-ledger_row.amount) as credits
      from public.credit_ledger ledger_row
      where ledger_row.organization_id = target_organization_id
        and ledger_row.ledger_kind = 'AI'
        and ledger_row.transaction_type in ('CONSUMPTION', 'REVERSAL')
        and ledger_row.created_at >= since
      group by 1, 2
    ) rows;
  elsif target_report_key = 'AUDIT_EXPORT' then
    select coalesce(jsonb_agg(row_data order by row_data ->> 'time' desc), '[]'::jsonb) into result
    from (
      select jsonb_build_object(
        'time', audit_row.created_at,
        'actor', coalesce(actor_row.full_name, 'System'),
        'action', audit_row.action,
        'resource_type', audit_row.resource_type,
        'resource_id', audit_row.resource_id,
        'branch', branch_row.name
      ) as row_data
      from public.audit_logs audit_row
      left join public.profiles actor_row on actor_row.id = audit_row.actor_id
      left join public.branches branch_row on branch_row.id = audit_row.branch_id
      where audit_row.organization_id = target_organization_id
        and audit_row.created_at >= since
        and (target_branch_id is null or audit_row.branch_id = target_branch_id)
      order by audit_row.created_at desc, audit_row.id desc
      limit 10000
    ) rows;
  end if;
  return coalesce(result, '[]'::jsonb);
end;
$$;
revoke all on function app_private.admin_report_rows(text, uuid, uuid) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_report_export_payload(uuid)'::regprocedure);
  anchor text := $a$  elsif export_row.report_key = 'INVENTORY' then$a$;
begin
  if position('admin_report_rows' in definition) > 0 then
    return;
  end if;
  if position(anchor in definition) = 0 then
    raise exception 'get_report_export_payload anchor not found';
  end if;
  execute replace(definition, anchor, $r$  elsif app_private.admin_report_permission(export_row.report_key) is not null then
    result := app_private.admin_report_rows(
      export_row.report_key, export_row.organization_id, export_row.branch_id);
  elsif export_row.report_key = 'INVENTORY' then$r$);
end;
$patch$;
