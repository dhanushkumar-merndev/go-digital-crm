-- Super Admin, phase 7: platform reports (§54.10 §60).
--
-- One read model per report type, each a bounded aggregate across dealerships (one row per
-- dealership, provider, module, plan, service or day), so the whole report is returned and
-- downloaded in full. The old page built its CSV from the first page of another list.
-- No customer data appears in any of these.

create or replace function public.get_platform_report(
  target_report text,
  target_from date default null,
  target_to date default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  range_from timestamptz := coalesce(target_from, (now() - interval '30 days')::date)::timestamptz;
  range_to timestamptz := (coalesce(target_to, now()::date) + 1)::timestamptz;
  rows jsonb;
  columns jsonb;
  chart jsonb;
begin
  perform app_private.require_platform_admin();
  if range_to <= range_from or range_to - range_from > interval '731 days' then
    raise exception using errcode = '22023', message = 'INVALID_REPORT_RANGE';
  end if;

  case target_report
  when 'dealership_growth' then
    columns := '[{"key":"day","label":"Day"},{"key":"new_dealerships","label":"New"},
                 {"key":"activated","label":"Activated"},{"key":"suspended","label":"Suspended"}]';
    chart := '{"kind":"line","label":"day","value":"new_dealerships","secondary":"activated"}';
    select coalesce(jsonb_agg(jsonb_build_object(
      'day', to_char(day_row.day, 'YYYY-MM-DD'),
      'new_dealerships', coalesce(created.value, 0),
      'activated', coalesce(moves.activated, 0),
      'suspended', coalesce(moves.suspended, 0)
    ) order by day_row.day), '[]'::jsonb) into rows
    from generate_series(date_trunc('day', range_from), range_to - interval '1 day', interval '1 day') as day_row(day)
    left join (select date_trunc('day', created_at) as day, count(*) value from public.organizations
               where created_at >= range_from and created_at < range_to group by 1) created
      on created.day = day_row.day
    left join (select date_trunc('day', created_at) as day,
                      count(*) filter (where to_status = 'ACTIVE'
                                         and from_status in ('UNDER_REVIEW', 'CHANGES_REQUIRED')) activated,
                      count(*) filter (where to_status = 'SUSPENDED') suspended
               from public.tenant_status_history
               where created_at >= range_from and created_at < range_to group by 1) moves
      on moves.day = day_row.day;

  when 'tenant_usage' then
    columns := '[{"key":"dealership","label":"Dealership"},{"key":"status","label":"Status"},
                 {"key":"plan","label":"Plan"},{"key":"branches","label":"Branches"},
                 {"key":"users","label":"Users"},{"key":"leads","label":"Leads"},
                 {"key":"bookings","label":"Bookings"},{"key":"credits_used","label":"Credits used"}]';
    chart := '{"kind":"bar","label":"dealership","value":"leads","secondary":"bookings"}';
    select coalesce(jsonb_agg(jsonb_build_object(
      'dealership', organization_row.name,
      'status', organization_row.status,
      'plan', plan_row.name,
      'branches', (select count(*) from public.branches where organization_id = organization_row.id
                   and deleted_at is null),
      'users', (select count(*) from public.profiles where organization_id = organization_row.id
                and deleted_at is null),
      'leads', (select count(*) from public.leads where organization_id = organization_row.id
                and created_at >= range_from and created_at < range_to),
      'bookings', (select count(*) from public.bookings where organization_id = organization_row.id
                   and created_at >= range_from and created_at < range_to),
      'credits_used', (select coalesce(-sum(amount), 0) from public.ai_credit_ledger
                       where organization_id = organization_row.id and ledger_kind = 'AI'
                         and transaction_type = 'CONSUMPTION'
                         and created_at >= range_from and created_at < range_to)
    ) order by organization_row.name), '[]'::jsonb) into rows
    from public.organizations organization_row
    left join public.subscription_plans plan_row on plan_row.id = organization_row.plan_id
    where organization_row.deleted_at is null;

  when 'module_adoption' then
    columns := '[{"key":"module","label":"Module"},{"key":"catalog","label":"In catalog"},
                 {"key":"dealerships_enabled","label":"Dealerships with it on"},
                 {"key":"dealerships_total","label":"Dealerships"},{"key":"adoption_percent","label":"Adoption %"}]';
    chart := '{"kind":"bar","label":"module","value":"dealerships_enabled"}';
    select coalesce(jsonb_agg(jsonb_build_object(
      'module', module_row.name,
      'catalog', case when module_row.active then 'On' else 'Off' end,
      'dealerships_enabled', enabled.value,
      'dealerships_total', totals.value,
      'adoption_percent', case when totals.value = 0 then 0
                               else round(enabled.value * 100.0 / totals.value, 1) end
    ) order by enabled.value desc, module_row.name), '[]'::jsonb) into rows
    from public.modules module_row
    cross join lateral (select count(*) value from public.organization_module_entitlements entitlement_row
                        join public.organizations organization_row on organization_row.id = entitlement_row.organization_id
                        where entitlement_row.module_id = module_row.id and entitlement_row.enabled
                          and organization_row.deleted_at is null) enabled
    cross join lateral (select count(*) value from public.organizations where deleted_at is null) totals;

  when 'credit_consumption' then
    columns := '[{"key":"dealership","label":"Dealership"},{"key":"allocated","label":"Allocated"},
                 {"key":"consumed","label":"Consumed"},{"key":"adjusted","label":"Adjustments and reversals"},
                 {"key":"balance_now","label":"Balance now"}]';
    chart := '{"kind":"bar","label":"dealership","value":"consumed","secondary":"allocated"}';
    select coalesce(jsonb_agg(row_data order by (row_data ->> 'consumed')::numeric desc,
                              row_data ->> 'dealership'), '[]'::jsonb) into rows
    from (
      select jsonb_build_object(
        'dealership', organization_row.name,
        'allocated', coalesce(sum(ledger_row.amount) filter (where ledger_row.transaction_type = 'ALLOCATION'
                       and ledger_row.created_at >= range_from and ledger_row.created_at < range_to), 0),
        'consumed', coalesce(-sum(ledger_row.amount) filter (where ledger_row.transaction_type = 'CONSUMPTION'
                       and ledger_row.created_at >= range_from and ledger_row.created_at < range_to), 0),
        'adjusted', coalesce(sum(ledger_row.amount) filter (where ledger_row.transaction_type in ('ADJUSTMENT', 'REVERSAL')
                       and ledger_row.created_at >= range_from and ledger_row.created_at < range_to), 0),
        'balance_now', coalesce(sum(ledger_row.amount), 0)
      ) row_data
      from public.organizations organization_row
      left join public.ai_credit_ledger ledger_row
        on ledger_row.organization_id = organization_row.id and ledger_row.ledger_kind = 'AI'
      where organization_row.deleted_at is null
      group by organization_row.id, organization_row.name
    ) per_dealership;

  when 'integration_health' then
    columns := '[{"key":"provider","label":"Provider"},{"key":"dealerships","label":"Dealerships"},
                 {"key":"connections","label":"Connections"},{"key":"failing","label":"Failing now"},
                 {"key":"events","label":"Events"},{"key":"failed_events","label":"Failed events"}]';
    chart := '{"kind":"bar","label":"provider","value":"events","secondary":"failed_events"}';
    select coalesce(jsonb_agg(to_jsonb(per_provider) order by per_provider.provider), '[]'::jsonb) into rows
    from (
      select account_row.provider_key as provider,
             count(distinct account_row.organization_id) as dealerships,
             count(distinct account_row.id) as connections,
             count(distinct account_row.id) filter (where account_row.status in ('ERROR', 'DISCONNECTED')) as failing,
             coalesce(sum(events.total), 0) as events,
             coalesce(sum(events.failed), 0) as failed_events
      from public.connected_accounts account_row
      left join lateral (select count(*) as total, count(*) filter (where status = 'FAILED') as failed
                         from public.provider_events
                         where connected_account_id = account_row.id
                           and received_at >= range_from and received_at < range_to) events on true
      where account_row.deleted_at is null
      group by account_row.provider_key
    ) per_provider;

  when 'support_usage' then
    columns := '[{"key":"dealership","label":"Dealership"},{"key":"requests","label":"Requests"},
                 {"key":"accepted","label":"Accepted"},{"key":"declined","label":"Declined"},
                 {"key":"sessions","label":"Sessions"},{"key":"minutes","label":"Minutes in support"}]';
    chart := '{"kind":"bar","label":"dealership","value":"requests","secondary":"sessions"}';
    select coalesce(jsonb_agg(row_data order by (row_data ->> 'requests')::integer desc,
                              row_data ->> 'dealership'), '[]'::jsonb) into rows
    from (
      select jsonb_build_object(
        'dealership', organization_row.name,
        'requests', (select count(*) from public.support_access_requests
                     where organization_id = organization_row.id
                       and created_at >= range_from and created_at < range_to),
        'accepted', (select count(*) from public.support_access_requests
                     where organization_id = organization_row.id and status = 'APPROVED'
                       and created_at >= range_from and created_at < range_to),
        'declined', (select count(*) from public.support_access_requests
                     where organization_id = organization_row.id and status = 'REJECTED'
                       and created_at >= range_from and created_at < range_to),
        'sessions', (select count(*) from public.support_sessions
                     where organization_id = organization_row.id
                       and starts_at >= range_from and starts_at < range_to),
        'minutes', (select coalesce(round(sum(extract(epoch from least(coalesce(ended_at, expires_at), now()) - starts_at)) / 60), 0)
                    from public.support_sessions
                    where organization_id = organization_row.id
                      and starts_at >= range_from and starts_at < range_to)
      ) row_data
      from public.organizations organization_row
      where organization_row.deleted_at is null
    ) per_dealership
    where (row_data ->> 'requests')::integer > 0 or (row_data ->> 'sessions')::integer > 0;

  when 'error_rate' then
    columns := '[{"key":"service","label":"Service"},{"key":"errors","label":"Errors"},
                 {"key":"dealerships","label":"Dealerships affected"},{"key":"last_error_at","label":"Last error"},
                 {"key":"last_code","label":"Last code"}]';
    chart := '{"kind":"bar","label":"service","value":"errors"}';
    select coalesce(jsonb_agg(jsonb_build_object(
      'service', service, 'errors', errors, 'dealerships', dealerships,
      'last_error_at', last_error_at, 'last_code', last_code
    ) order by errors desc, service), '[]'::jsonb) into rows
    from (
      select service, count(*) errors, count(distinct organization_id) dealerships,
             max(created_at) last_error_at,
             (array_agg(safe_code order by created_at desc))[1] last_code
      from public.error_logs
      where created_at >= range_from and created_at < range_to
      group by service
    ) per_service;

  when 'security_events' then
    columns := '[{"key":"day","label":"Day"},{"key":"failed_logins","label":"Failed sign-ins"},
                 {"key":"lockouts","label":"Lockouts"},{"key":"mfa_failures","label":"MFA failures"},
                 {"key":"other","label":"Other security events"}]';
    chart := '{"kind":"line","label":"day","value":"failed_logins","secondary":"lockouts"}';
    select coalesce(jsonb_agg(jsonb_build_object(
      'day', to_char(day_row.day, 'YYYY-MM-DD'),
      'failed_logins', coalesce(events.failed_logins, 0),
      'lockouts', coalesce(events.lockouts, 0),
      'mfa_failures', coalesce(events.mfa_failures, 0),
      'other', coalesce(events.other, 0)
    ) order by day_row.day), '[]'::jsonb) into rows
    from generate_series(date_trunc('day', range_from), range_to - interval '1 day', interval '1 day') as day_row(day)
    left join (
      select date_trunc('day', created_at) as day,
             count(*) filter (where action = 'security.login_failed') failed_logins,
             count(*) filter (where action = 'security.login_locked') lockouts,
             count(*) filter (where action = 'security.mfa_failed') mfa_failures,
             count(*) filter (where action not in ('security.login_failed', 'security.login_locked',
                                                   'security.mfa_failed')) other
      from public.audit_logs
      where action like 'security.%' and created_at >= range_from and created_at < range_to
      group by 1
    ) events on events.day = day_row.day;

  when 'retention' then
    columns := '[{"key":"dealership","label":"Dealership"},{"key":"status","label":"Status"},
                 {"key":"requested_at","label":"Requested"},{"key":"purge_after","label":"Purge after"},
                 {"key":"legal_hold","label":"Legal hold"},{"key":"restored_at","label":"Restored"}]';
    chart := null;
    select coalesce(jsonb_agg(jsonb_build_object(
      'dealership', organization_row.name,
      'status', deletion_row.status,
      'requested_at', deletion_row.created_at,
      'purge_after', deletion_row.purge_after,
      'legal_hold', case when deletion_row.legal_hold then 'Yes' else 'No' end,
      'restored_at', deletion_row.restored_at
    ) order by deletion_row.created_at desc), '[]'::jsonb) into rows
    from public.deletion_requests deletion_row
    join public.organizations organization_row on organization_row.id = deletion_row.organization_id
    where deletion_row.resource_type = 'ORGANIZATION'
      and deletion_row.created_at >= range_from and deletion_row.created_at < range_to;

  when 'plan_usage' then
    columns := '[{"key":"plan","label":"Plan"},{"key":"active","label":"Plan active"},
                 {"key":"dealerships","label":"Dealerships"},{"key":"users","label":"Users"},
                 {"key":"max_users","label":"User limit"},{"key":"monthly_credits","label":"Monthly Credits"}]';
    chart := '{"kind":"bar","label":"plan","value":"dealerships"}';
    select coalesce(jsonb_agg(jsonb_build_object(
      'plan', coalesce(per_plan.name, 'No plan'),
      'active', case when per_plan.id is null then '—' when per_plan.active then 'Yes' else 'No' end,
      'dealerships', per_plan.dealerships,
      'users', per_plan.users,
      'max_users', per_plan.max_users,
      'monthly_credits', per_plan.monthly_credit_allowance
    ) order by per_plan.dealerships desc, per_plan.name), '[]'::jsonb) into rows
    from (
      select plan_row.id, plan_row.name, plan_row.active, plan_row.max_users,
             plan_row.monthly_credit_allowance,
             count(distinct organization_row.id) as dealerships,
             count(profile_row.id) as users
      from public.organizations organization_row
      left join public.subscription_plans plan_row on plan_row.id = organization_row.plan_id
      left join public.profiles profile_row
        on profile_row.organization_id = organization_row.id and profile_row.deleted_at is null
      where organization_row.deleted_at is null
      group by plan_row.id, plan_row.name, plan_row.active, plan_row.max_users,
               plan_row.monthly_credit_allowance
    ) per_plan;

  else
    raise exception using errcode = '22023', message = 'UNKNOWN_REPORT';
  end case;

  insert into public.audit_logs (actor_id, action, resource_type, resource_id, metadata)
  values (auth.uid(), 'platform.report_viewed', 'platform_report', target_report,
          jsonb_build_object('platform', true, 'from', range_from::date, 'to', (range_to - interval '1 day')::date));

  return jsonb_build_object(
    'report', target_report,
    'from', range_from::date,
    'to', (range_to - interval '1 day')::date,
    'generated_at', now(),
    'columns', columns,
    'chart', chart,
    'rows', rows
  );
end;
$$;
revoke all on function public.get_platform_report(text, date, date) from public, anon;
grant execute on function public.get_platform_report(text, date, date) to authenticated;
