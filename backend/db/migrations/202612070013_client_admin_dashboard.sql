-- Client Admin, phase 1: the administration dashboard gets every KPI in §54.6 §7, a 30-day
-- activity trend, per-branch users/leads/bookings and the counts behind its attention list.
-- Patched from the live definition: the existing keys stay, the new ones are merged in just
-- before the function returns, computed in the caller's branch scope.

do $patch$
declare
  definition text := pg_get_functiondef('public.get_admin_overview()'::regprocedure);
  anchor text := $a$  ) into result;

  return result;
end;$a$;
  replacement text := $r$  ) into result;

  result := result || app_private.admin_overview_extras(
    actor_organization_id, organization_wide, visible_branch_ids
  );
  result := jsonb_set(result, '{kpis}', (result -> 'kpis') || (result -> 'extra_kpis'));
  return result - 'extra_kpis';
end;$r$;
begin
  if position('admin_overview_extras' in definition) > 0 then
    return;
  end if;
  if position(anchor in definition) = 0 then
    raise exception 'get_admin_overview anchor not found';
  end if;
  -- The helper must exist before the patched body is compiled.
  execute $helper$
create or replace function app_private.admin_overview_extras(
  target_organization_id uuid,
  organization_wide boolean,
  visible_branch_ids uuid[]
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $body$
declare
  scope_user_ids uuid[];
  today timestamptz := date_trunc('day', now());
  month_start timestamptz := date_trunc('month', now());
  extra_kpis jsonb;
begin
  select coalesce(array_agg(distinct assignment_row.user_id), '{}'::uuid[])
  into scope_user_ids
  from public.user_role_assignments assignment_row
  join public.profiles profile_row
    on profile_row.id = assignment_row.user_id
   and profile_row.organization_id = assignment_row.organization_id
   and profile_row.deleted_at is null
  join public.roles role_row
    on role_row.id = assignment_row.role_id
   and role_row.role_key <> 'super_admin'
  where assignment_row.organization_id = target_organization_id
    and assignment_row.active
    and (
      organization_wide
      or assignment_row.scope_branch_id = any(visible_branch_ids)
      or assignment_row.selected_branch_ids && visible_branch_ids
    );

  select jsonb_build_object(
    'leads_today', (
      select count(*) from public.leads lead_row
      where lead_row.organization_id = target_organization_id
        and lead_row.deleted_at is null
        and lead_row.created_at >= today
        and (organization_wide or lead_row.branch_id = any(visible_branch_ids))
    ),
    'bookings_this_month', (
      select count(*) from public.bookings booking_row
      where booking_row.organization_id = target_organization_id
        and booking_row.deleted_at is null
        and booking_row.created_at >= month_start
        and (organization_wide or booking_row.branch_id = any(visible_branch_ids))
    ),
    -- The wallet is tenant-wide; a branch-scoped administrator does not see it.
    'credits_remaining', case when organization_wide then coalesce((
      select balance_row.balance from public.credit_balances balance_row
      where balance_row.organization_id = target_organization_id
        and balance_row.ledger_kind = 'AI'
    ), 0) end,
    'low_credit_threshold', coalesce((
      select (setting_row.value #>> '{}')::numeric from public.platform_settings setting_row
      where setting_row.key = 'low_credit_threshold'), 500),
    'locked_users', (
      select count(*) from public.profiles profile_row
      join auth.users user_row on user_row.id = profile_row.id
      where profile_row.id = any(scope_user_ids)
        and exists (
          select 1 from auth.login_lockouts lock_row
          where lock_row.locked_until > now()
            and (
              (lock_row.kind = 'password' and lock_row.subject = encode(
                pg_catalog.sha256(convert_to(lower(coalesce(user_row.email, '')), 'UTF8')), 'hex'))
              or (lock_row.kind = 'mfa' and lock_row.subject = profile_row.id::text)
            )
        )
    ),
    'mfa_not_enrolled', (
      select count(distinct profile_row.id) from public.profiles profile_row
      join public.user_role_assignments assignment_row
        on assignment_row.user_id = profile_row.id and assignment_row.active
      join public.roles role_row on role_row.id = assignment_row.role_id
      where profile_row.id = any(scope_user_ids)
        and profile_row.active
        and (profile_row.mfa_required or role_row.mfa_required)
        and not exists (
          select 1 from auth.mfa_factors factor_row
          where factor_row.user_id = profile_row.id and factor_row.status = 'verified'
        )
    ),
    'lead_mapping_errors_7d', case when organization_wide then (
      select count(*) from public.provider_events event_row
      where event_row.organization_id = target_organization_id
        and event_row.status in ('UNMAPPED', 'FAILED')
        and event_row.received_at > now() - interval '7 days'
    ) else 0 end,
    'branches_without_team', (
      select count(*) from public.branches branch_row
      where branch_row.organization_id = target_organization_id
        and branch_row.id = any(visible_branch_ids)
        and branch_row.active
        and not exists (
          select 1 from public.teams team_row
          where team_row.branch_id = branch_row.id and team_row.active
        )
    ),
    'stale_unassigned_leads', (
      select count(*) from public.leads lead_row
      where lead_row.organization_id = target_organization_id
        and lead_row.deleted_at is null
        and lead_row.assigned_user_id is null
        and lead_row.lifecycle_status <> 'Lost'
        and lead_row.created_at < now() - interval '1 hour'
        and (organization_wide or lead_row.branch_id = any(visible_branch_ids))
    )
  ) into extra_kpis;

  extra_kpis := extra_kpis || jsonb_build_object(
    'pending_admin_issues',
      (extra_kpis ->> 'locked_users')::bigint
      + (extra_kpis ->> 'mfa_not_enrolled')::bigint
      + (extra_kpis ->> 'lead_mapping_errors_7d')::bigint
      + (extra_kpis ->> 'branches_without_team')::bigint
      + case when (extra_kpis ->> 'stale_unassigned_leads')::bigint > 0 then 1 else 0 end
      + case when (extra_kpis ->> 'credits_remaining') is not null
          and (extra_kpis ->> 'credits_remaining')::numeric
              < (extra_kpis ->> 'low_credit_threshold')::numeric then 1 else 0 end
  );

  return jsonb_build_object(
    'extra_kpis', extra_kpis,
    'activity_30d', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'date', to_char(day_row.day, 'YYYY-MM-DD'),
        'active_users', coalesce(actor_counts.value, 0),
        'leads', coalesce(lead_counts.value, 0),
        'bookings', coalesce(booking_counts.value, 0),
        'integration_events', coalesce(event_counts.value, 0)
      ) order by day_row.day), '[]'::jsonb)
      from generate_series(today - interval '29 days', today, interval '1 day') as day_row(day)
      left join (
        select date_trunc('day', audit_row.created_at) as day,
          count(distinct audit_row.actor_id) as value
        from public.audit_logs audit_row
        where audit_row.organization_id = target_organization_id
          and audit_row.created_at >= today - interval '29 days'
          and audit_row.actor_id = any(scope_user_ids)
        group by 1
      ) actor_counts on actor_counts.day = day_row.day
      left join (
        select date_trunc('day', lead_row.created_at) as day, count(*) as value
        from public.leads lead_row
        where lead_row.organization_id = target_organization_id
          and lead_row.deleted_at is null
          and lead_row.created_at >= today - interval '29 days'
          and (organization_wide or lead_row.branch_id = any(visible_branch_ids))
        group by 1
      ) lead_counts on lead_counts.day = day_row.day
      left join (
        select date_trunc('day', booking_row.created_at) as day, count(*) as value
        from public.bookings booking_row
        where booking_row.organization_id = target_organization_id
          and booking_row.deleted_at is null
          and booking_row.created_at >= today - interval '29 days'
          and (organization_wide or booking_row.branch_id = any(visible_branch_ids))
        group by 1
      ) booking_counts on booking_counts.day = day_row.day
      left join (
        select date_trunc('day', event_row.received_at) as day, count(*) as value
        from public.provider_events event_row
        where organization_wide
          and event_row.organization_id = target_organization_id
          and event_row.received_at >= today - interval '29 days'
        group by 1
      ) event_counts on event_counts.day = day_row.day
    ),
    'branch_overview', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'name', branch_row.name,
        'leads', (
          select count(*) from public.leads lead_row
          where lead_row.organization_id = target_organization_id
            and lead_row.branch_id = branch_row.id
            and lead_row.deleted_at is null
            and lead_row.created_at >= today - interval '29 days'
        ),
        'bookings', (
          select count(*) from public.bookings booking_row
          where booking_row.organization_id = target_organization_id
            and booking_row.branch_id = branch_row.id
            and booking_row.deleted_at is null
            and booking_row.created_at >= today - interval '29 days'
        )
      ) order by branch_row.name), '[]'::jsonb)
      from public.branches branch_row
      where branch_row.organization_id = target_organization_id
        and branch_row.id = any(visible_branch_ids)
        and branch_row.deleted_at is null
    )
  );
end;
$body$;
$helper$;
  execute 'revoke all on function app_private.admin_overview_extras(uuid, boolean, uuid[]) from public, anon, authenticated';
  execute replace(definition, anchor, replacement);
end;
$patch$;
