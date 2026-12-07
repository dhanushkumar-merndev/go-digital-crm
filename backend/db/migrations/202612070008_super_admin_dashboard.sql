-- Super Admin, phase 7: the platform dashboard gets every KPI in §54.10, growth and usage
-- series, and a wider attention list. Patched from the live definition; existing keys stay,
-- so an older client keeps working. crm-api's dashboard cache schema for this resource is
-- bumped in the same change, so cached copies of the old shape are dropped.

do $patch$
declare
  definition text := pg_get_functiondef('public.get_platform_dashboard()'::regprocedure);
  kpi_anchor text := $a$      'pending_support', (
        select count(*)
        from public.support_access_requests request_row
        where request_row.status = 'PENDING'
      )
    ),$a$;
  kpi_replacement text := $r$      'pending_support', (
        select count(*)
        from public.support_access_requests request_row
        where request_row.status = 'PENDING'
      ),
      'total_dealerships', (
        select count(*) from public.organizations where deleted_at is null
      ),
      'under_review', (
        select count(*) from public.organizations
        where status = 'UNDER_REVIEW' and deleted_at is null
      ),
      'suspended', (
        select count(*) from public.organizations
        where status = 'SUSPENDED' and deleted_at is null
      ),
      'total_users', (
        select count(*) from public.profiles where deleted_at is null
      ),
      'active_users_30d', (
        select count(*) from auth.users
        where last_sign_in_at > now() - interval '30 days'
      ),
      'leads_today', (
        select count(*) from public.leads where created_at >= date_trunc('day', now())
      ),
      'bookings_this_month', (
        select count(*) from public.bookings where created_at >= date_trunc('month', now())
      ),
      'credits_used_30d', (
        select coalesce(-sum(amount) filter (where transaction_type = 'CONSUMPTION'), 0)
        from public.ai_credit_ledger
        where ledger_kind = 'AI' and created_at > now() - interval '30 days'
      ),
      'active_integrations', (
        select count(*) from public.connected_accounts
        where deleted_at is null and status = 'CONNECTED'
      ),
      'active_support_sessions', (
        select count(*) from public.support_sessions
        where ended_at is null and expires_at > now()
      ),
      'security_alerts', (
        (select count(*) from auth.login_lockouts where locked_until > now())
        + (select count(*) from (
            select subject from auth.login_failures
            where created_at > now() - interval '24 hours'
            group by subject having count(*) >= 5 and count(distinct ip) >= 2
          ) suspicious)
      ),
      'failed_jobs_24h', (
        select count(*) from jobs.jobs
        where status = 'failed' and finished_at > now() - interval '24 hours'
      )
    ),
    'growth_30d', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'name', to_char(day_row.day, 'DD Mon'),
        'value', coalesce(created.value, 0),
        'secondary', coalesce(activated.value, 0)
      ) order by day_row.day), '[]'::jsonb)
      from generate_series(date_trunc('day', now()) - interval '29 days', date_trunc('day', now()),
                           interval '1 day') as day_row(day)
      left join (
        select date_trunc('day', created_at) as day, count(*) as value
        from public.organizations where created_at >= date_trunc('day', now()) - interval '29 days'
        group by 1
      ) created on created.day = day_row.day
      left join (
        select date_trunc('day', created_at) as day, count(*) as value
        from public.tenant_status_history
        where to_status = 'ACTIVE' and from_status in ('UNDER_REVIEW', 'CHANGES_REQUIRED')
          and created_at >= date_trunc('day', now()) - interval '29 days'
        group by 1
      ) activated on activated.day = day_row.day
    ),
    'growth_12m', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'name', to_char(month_row.month, 'Mon YY'),
        'value', coalesce(created.value, 0),
        'secondary', coalesce(activated.value, 0)
      ) order by month_row.month), '[]'::jsonb)
      from generate_series(date_trunc('month', now()) - interval '11 months', date_trunc('month', now()),
                           interval '1 month') as month_row(month)
      left join (
        select date_trunc('month', created_at) as month, count(*) as value
        from public.organizations where created_at >= date_trunc('month', now()) - interval '11 months'
        group by 1
      ) created on created.month = month_row.month
      left join (
        select date_trunc('month', created_at) as month, count(*) as value
        from public.tenant_status_history
        where to_status = 'ACTIVE' and from_status in ('UNDER_REVIEW', 'CHANGES_REQUIRED')
          and created_at >= date_trunc('month', now()) - interval '11 months'
        group by 1
      ) activated on activated.month = month_row.month
    ),
    'usage_30d', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'name', to_char(day_row.day, 'DD Mon'),
        'value', coalesce(lead_counts.value, 0),
        'secondary', coalesce(job_counts.value, 0)
      ) order by day_row.day), '[]'::jsonb)
      from generate_series(date_trunc('day', now()) - interval '29 days', date_trunc('day', now()),
                           interval '1 day') as day_row(day)
      left join (
        select date_trunc('day', created_at) as day, count(*) as value
        from public.leads where created_at >= date_trunc('day', now()) - interval '29 days'
        group by 1
      ) lead_counts on lead_counts.day = day_row.day
      left join (
        select date_trunc('day', finished_at) as day, count(*) as value
        from jobs.jobs where finished_at >= date_trunc('day', now()) - interval '29 days'
        group by 1
      ) job_counts on job_counts.day = day_row.day
    ),$r$;
  attention_anchor text := $a$          where request_row.status = 'PENDING'
            and organization_row.deleted_at is null
        ) attention_candidate$a$;
  attention_replacement text := $r$          where request_row.status = 'PENDING'
            and organization_row.deleted_at is null

          union all

          select
            organization_row.id,
            organization_row.name,
            'Credits are below the low-balance line ('
              || coalesce(balance_row.balance, 0)::text || ' left).',
            case when coalesce(balance_row.balance, 0) <= 0 then 'high' else 'medium' end,
            '/super-admin/credits-usage/' || organization_row.id::text,
            case when coalesce(balance_row.balance, 0) <= 0 then 1 else 3 end,
            now()
          from public.organizations organization_row
          left join lateral (
            select sum(ledger_row.amount) as balance
            from public.ai_credit_ledger ledger_row
            where ledger_row.organization_id = organization_row.id
              and ledger_row.ledger_kind = 'AI'
          ) balance_row on true
          where organization_row.status = 'ACTIVE'
            and organization_row.deleted_at is null
            and coalesce(balance_row.balance, 0) < coalesce((
              select (setting_row.value #>> '{}')::numeric from public.platform_settings setting_row
              where setting_row.key = 'low_credit_threshold'), 500)

          union all

          select
            organization_row.id,
            organization_row.name,
            'An integration connection is failing: '
              || coalesce(connection_row.display_name, connection_row.provider_key) || '.',
            'high',
            '/super-admin/integrations-providers',
            1,
            coalesce(connection_row.updated_at, now())
          from public.connected_accounts connection_row
          join public.organizations organization_row on organization_row.id = connection_row.organization_id
          where connection_row.deleted_at is null
            and connection_row.status = 'ERROR'
            and organization_row.deleted_at is null

          union all

          select
            deletion_row.organization_id,
            organization_row.name,
            'Scheduled purge in less than 7 days.',
            'high',
            '/super-admin/data-retention/' || deletion_row.id::text,
            1,
            deletion_row.purge_after
          from public.deletion_requests deletion_row
          join public.organizations organization_row on organization_row.id = deletion_row.organization_id
          where deletion_row.purge_after between now() and now() + interval '7 days'
            and not deletion_row.legal_hold
            and deletion_row.restored_at is null
        ) attention_candidate$r$;
  -- Platform-wide items (no dealership): a backup that failed, background jobs failing.
  platform_anchor text := $a$        order by attention_candidate.priority, attention_candidate.updated_at desc
        limit 8$a$;
  platform_replacement text := $r$        order by attention_candidate.priority, attention_candidate.updated_at desc
        limit 10$r$;
begin
  if position('growth_30d' in definition) > 0 then
    return;
  end if;
  if position(kpi_anchor in definition) = 0
     or position(attention_anchor in definition) = 0
     or position(platform_anchor in definition) = 0 then
    raise exception 'get_platform_dashboard anchor not found';
  end if;
  execute replace(replace(replace(definition, kpi_anchor, kpi_replacement),
                          attention_anchor, attention_replacement),
                  platform_anchor, platform_replacement);
end;
$patch$;

-- Platform-wide health lines for the dashboard, separate from per-dealership attention so
-- the attention rows keep their organization_id.
create or replace function public.get_platform_dashboard_health()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform app_private.require_platform_admin();
  return jsonb_build_object(
    'last_backup', (
      select jsonb_build_object('status', status, 'finished_at', finished_at, 'error', error)
      from public.backup_runs order by requested_at desc limit 1
    ),
    'failed_jobs_24h', (
      select coalesce(jsonb_agg(jsonb_build_object('task', task, 'count', failures)
                                order by failures desc), '[]'::jsonb)
      from (
        select task, count(*) as failures from jobs.jobs
        where status = 'failed' and finished_at > now() - interval '24 hours'
        group by task order by count(*) desc limit 5
      ) failing
    )
  );
end;
$$;
revoke all on function public.get_platform_dashboard_health() from public, anon;
grant execute on function public.get_platform_dashboard_health() to authenticated;
