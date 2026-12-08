-- Allow custom date ranges (target_from, target_to in Asia/Kolkata) on get_platform_dashboard_insights
-- while keeping target_days backwards-compatible for existing callers.

drop function if exists public.get_platform_dashboard_insights(integer);

create or replace function public.get_platform_dashboard_insights(
  target_days integer default 30,
  target_from date default null,
  target_to date default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  today_ist date := timezone('Asia/Kolkata', now())::date;
  effective_from date;
  effective_to date;
  effective_days integer;
  range_start timestamptz;
  range_end timestamptz;
  bucket_step interval;
  series_start date;
  series_end date;
  result jsonb;
begin
  perform app_private.require_platform_admin();

  if target_from is not null and target_to is not null and target_from > target_to then
    raise exception using errcode = '22023', message = 'INVALID_DASHBOARD_RANGE';
  end if;

  if target_from is null and target_to is null then
    if target_days is null or target_days < 1 or target_days > 3660 then
      raise exception using errcode = '22023', message = 'INVALID_DASHBOARD_RANGE';
    end if;
    effective_to := today_ist;
    effective_from := today_ist - (target_days - 1);
  else
    effective_to := coalesce(target_to, today_ist);
    effective_from := coalesce(target_from, effective_to - greatest(coalesce(target_days, 30) - 1, 0));
  end if;

  effective_days := greatest(1, (effective_to - effective_from) + 1);
  range_start := timezone('Asia/Kolkata', effective_from::timestamp);
  range_end := timezone('Asia/Kolkata', (effective_to + 1)::timestamp);

  if effective_days > 90 then
    bucket_step := interval '1 month';
    series_start := date_trunc('month', effective_from::timestamp)::date;
    series_end := date_trunc('month', effective_to::timestamp)::date;
  else
    bucket_step := interval '1 day';
    series_start := effective_from;
    series_end := effective_to;
  end if;

  with tenants as materialized (
    select organization_row.id, organization_row.name, organization_row.status::text as status,
      organization_row.plan_id, organization_row.created_at, organization_row.deleted_at
    from public.organizations organization_row
  ),
  live_tenants as materialized (
    select * from tenants
    where deleted_at is null and status in ('ACTIVE', 'SUPPORT_MAINTENANCE')
  ),
  last_seen as materialized (
    select profile_row.organization_id, max(user_row.last_sign_in_at) as last_sign_in_at,
      count(*) filter (where profile_row.active) as users
    from public.profiles profile_row
    join auth.users user_row on user_row.id = profile_row.id
    where profile_row.organization_id is not null and profile_row.deleted_at is null
    group by profile_row.organization_id
  ),
  tenant_leads as materialized (
    select lead_row.organization_id, count(*) as leads
    from public.leads lead_row
    where lead_row.created_at >= range_start
      and lead_row.created_at < range_end
    group by lead_row.organization_id
  ),
  balances as materialized (
    select ledger_row.organization_id, sum(ledger_row.amount) as balance,
      sum(-least(ledger_row.amount, 0))
        filter (where ledger_row.created_at >= range_start and ledger_row.created_at < range_end) as used
    from public.credit_ledger ledger_row
    where ledger_row.ledger_kind = 'AI'
    group by ledger_row.organization_id
  ),
  privileged as materialized (
    select distinct profile_row.id,
      app_private.tenant_user_mfa_enrolled(profile_row.id) as mfa_enrolled
    from public.profiles profile_row
    join public.user_role_assignments assignment_row
      on assignment_row.user_id = profile_row.id and assignment_row.active
    join public.roles role_row on role_row.id = assignment_row.role_id
    where profile_row.active and profile_row.deleted_at is null
      and (profile_row.mfa_required or role_row.mfa_required
           or role_row.role_key in ('super_admin', 'business_owner', 'client_admin',
                                    'system_administrator', 'gm_sales'))
  )
  select jsonb_build_object(
    'days', effective_days,
    'lifecycle', jsonb_build_object(
      'created', (select count(*) from tenants),
      'onboarding', (select count(*) from tenants where deleted_at is null and status in ('ONBOARDING', 'CHANGES_REQUIRED')),
      'under_review', (select count(*) from tenants where deleted_at is null and status = 'UNDER_REVIEW'),
      'active', (select count(*) from live_tenants),
      'suspended', (select count(*) from tenants where deleted_at is null and status = 'SUSPENDED'),
      'rejected', (select count(*) from tenants where deleted_at is null and status = 'REJECTED'),
      'soft_deleted', (select count(*) from tenants where deleted_at is not null),
      -- Days from reaching UNDER_REVIEW to the next ACTIVE, for tenants approved in the range.
      'avg_review_days', (
        select round(avg(extract(epoch from approved.created_at - submitted.created_at) / 86400)::numeric, 1)
        from public.tenant_status_history approved
        cross join lateral (
          select history_row.created_at
          from public.tenant_status_history history_row
          where history_row.organization_id = approved.organization_id
            and history_row.to_status::text = 'UNDER_REVIEW'
            and history_row.created_at <= approved.created_at
          order by history_row.created_at desc
          limit 1
        ) submitted
        where approved.to_status::text = 'ACTIVE'
          and approved.from_status::text = 'UNDER_REVIEW'
          and approved.created_at >= range_start
          and approved.created_at < range_end
      ),
      'approved_in_range', (
        select count(*) from public.tenant_status_history
        where to_status::text = 'ACTIVE'
          and from_status::text = 'UNDER_REVIEW'
          and created_at >= range_start
          and created_at < range_end
      )
    ),
    'quiet', coalesce((
      select jsonb_agg(jsonb_build_object('id', quiet_row.id, 'name', quiet_row.name,
        'last_sign_in_at', quiet_row.last_sign_in_at, 'users', quiet_row.users)
        order by quiet_row.last_sign_in_at nulls first, quiet_row.name)
      from (
        select live_tenants.id, live_tenants.name, last_seen.last_sign_in_at, coalesce(last_seen.users, 0) as users
        from live_tenants
        left join last_seen on last_seen.organization_id = live_tenants.id
        where last_seen.last_sign_in_at is null or last_seen.last_sign_in_at < now() - interval '7 days'
        order by last_seen.last_sign_in_at nulls first, live_tenants.name
        limit 8
      ) quiet_row
    ), '[]'::jsonb),
    'quiet_total', (
      select count(*) from live_tenants
      left join last_seen on last_seen.organization_id = live_tenants.id
      where last_seen.last_sign_in_at is null or last_seen.last_sign_in_at < now() - interval '7 days'
    ),
    'active_tenants', coalesce((
      select jsonb_agg(jsonb_build_object('id', ranked.id, 'name', ranked.name, 'leads', ranked.leads)
        order by ranked.leads desc, ranked.name)
      from (
        select live_tenants.id, live_tenants.name, coalesce(tenant_leads.leads, 0) as leads
        from live_tenants
        left join tenant_leads on tenant_leads.organization_id = live_tenants.id
        order by coalesce(tenant_leads.leads, 0) desc, live_tenants.name
        limit 8
      ) ranked
    ), '[]'::jsonb),
    'plan_mix', coalesce((
      select jsonb_agg(jsonb_build_object('name', plan_name, 'value', tenant_count) order by tenant_count desc, plan_name)
      from (
        select coalesce(plan_row.name, 'No plan') as plan_name, count(*) as tenant_count
        from tenants
        left join public.subscription_plans plan_row on plan_row.id = tenants.plan_id
        where tenants.deleted_at is null
        group by 1
      ) plans
    ), '[]'::jsonb),
    'module_adoption', coalesce((
      select jsonb_agg(jsonb_build_object('key', module_row.module_key, 'name', module_row.name,
        'enabled', adoption.enabled, 'total', adoption.total) order by adoption.enabled desc, module_row.name)
      from public.modules module_row
      cross join lateral (
        select count(*) filter (where entitlement_row.enabled and not coalesce(entitlement_row.tenant_disabled, false)
                                  and (entitlement_row.valid_until is null or entitlement_row.valid_until > now())) as enabled,
          (select count(*) from live_tenants) as total
        from live_tenants
        left join public.organization_module_entitlements entitlement_row
          on entitlement_row.organization_id = live_tenants.id and entitlement_row.module_id = module_row.id
      ) adoption
      where module_row.active
    ), '[]'::jsonb),
    'credits', jsonb_build_object(
      'allocated', coalesce((select sum(greatest(amount, 0)) from public.credit_ledger where ledger_kind = 'AI'), 0),
      'remaining', coalesce((select sum(balance) from balances), 0),
      'used', coalesce((select sum(used) from balances), 0),
      'low_or_empty', (
        select count(*) from live_tenants
        left join balances on balances.organization_id = live_tenants.id
        where coalesce(balances.balance, 0) < coalesce((
          select (value #>> '{}')::bigint from public.platform_settings where key = 'low_credit_threshold'), 500)
      ),
      'top', coalesce((
        select jsonb_agg(jsonb_build_object('id', top_row.organization_id, 'name', top_row.name, 'value', top_row.used)
          order by top_row.used desc)
        from (
          select balances.organization_id, tenants.name, balances.used
          from balances join tenants on tenants.id = balances.organization_id
          where coalesce(balances.used, 0) > 0
          order by balances.used desc
          limit 6
        ) top_row
      ), '[]'::jsonb)
    ),
    'providers', coalesce((
      select jsonb_agg(jsonb_build_object('provider', provider_key, 'healthy', healthy, 'warning', warning, 'failed', failed)
        order by failed desc, warning desc, provider_key)
      from (
        select account_row.provider_key,
          count(*) filter (where account_row.status::text = 'CONNECTED' and account_row.last_error_code is null) as healthy,
          count(*) filter (where account_row.status::text = 'CONNECTED' and account_row.last_error_code is not null) as warning,
          count(*) filter (where account_row.status::text in ('ERROR', 'DISCONNECTED')) as failed
        from public.connected_accounts account_row
        join tenants on tenants.id = account_row.organization_id and tenants.deleted_at is null
        where account_row.deleted_at is null and account_row.status::text <> 'DISABLED'
        group by account_row.provider_key
      ) provider_rows
    ), '[]'::jsonb),
    'storage', jsonb_build_object(
      'bytes', coalesce((select sum(size_bytes) from public.object_files where deleted_at is null), 0),
      'files', (select count(*) from public.object_files where deleted_at is null),
      'top', coalesce((
        select jsonb_agg(jsonb_build_object('id', storage_row.organization_id, 'name', storage_row.name, 'bytes', storage_row.bytes)
          order by storage_row.bytes desc)
        from (
          select file_row.organization_id, tenants.name, sum(file_row.size_bytes) as bytes
          from public.object_files file_row
          join tenants on tenants.id = file_row.organization_id
          where file_row.deleted_at is null
          group by 1, 2
          order by bytes desc
          limit 5
        ) storage_row
      ), '[]'::jsonb)
    ),
    'security', jsonb_build_object(
      'privileged', (select count(*) from privileged),
      'privileged_mfa', (select count(*) from privileged where mfa_enrolled),
      'failed_logins_24h', (select count(*) from auth.login_failures where created_at > now() - interval '24 hours'),
      'locked_now', (select count(*) from auth.login_lockouts where locked_until > now())
    ),
    'support', jsonb_build_object(
      'pending', (select count(*) from public.support_access_requests where status::text = 'PENDING'),
      'live', coalesce((
        select jsonb_agg(jsonb_build_object('id', session_row.id, 'organization_id', session_row.organization_id,
          'name', tenants.name, 'purpose', session_row.purpose, 'expires_at', session_row.expires_at)
          order by session_row.expires_at)
        from public.support_sessions session_row
        join tenants on tenants.id = session_row.organization_id
        where session_row.ended_at is null and session_row.expires_at > now()
      ), '[]'::jsonb)
    ),
    'jobs_daily', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', to_char(bucket.day, case when effective_days > 90 then 'Mon YY' else 'DD Mon' end),
        'done', count(job_row.id) filter (where job_row.status = 'succeeded'),
        'failed', count(job_row.id) filter (where job_row.status = 'failed')
      ) order by bucket.day)
      from (
        select gs::date as day
        from generate_series(series_start::timestamp, series_end::timestamp, bucket_step) gs
      ) bucket
      left join jobs.jobs job_row
        on job_row.finished_at >= greatest(range_start, timezone('Asia/Kolkata', bucket.day::timestamp))
       and job_row.finished_at < least(range_end, timezone('Asia/Kolkata', (bucket.day + bucket_step)::timestamp))
      group by bucket.day
    ), '[]'::jsonb),
    'feed', coalesce((
      select jsonb_agg(jsonb_build_object('id', feed_row.id, 'created_at', feed_row.created_at,
        'action', feed_row.action, 'organization_id', feed_row.organization_id,
        'organization_name', feed_row.organization_name, 'actor_name', feed_row.actor_name)
        order by feed_row.created_at desc, feed_row.id desc)
      from (
        select audit_row.id, audit_row.created_at, audit_row.action, audit_row.organization_id,
          tenants.name as organization_name, actor.full_name as actor_name
        from public.audit_logs audit_row
        left join tenants on tenants.id = audit_row.organization_id
        left join public.profiles actor on actor.id = audit_row.actor_id
        where (audit_row.action like 'tenant.%' or audit_row.action like 'support.%'
               or audit_row.action like 'platform.%')
          and audit_row.action not in ('platform.report_viewed')
        order by audit_row.created_at desc, audit_row.id desc
        limit 12
      ) feed_row
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

revoke all on function public.get_platform_dashboard_insights(integer, date, date) from public, anon;
grant execute on function public.get_platform_dashboard_insights(integer, date, date) to authenticated;

