-- Monthly targets per person (owner decision 2026-12-11).
--
-- A Team Manager sets targets for the Sales Consultants and Telecallers in the teams
-- they manage; a Sales Manager for every team in their branches. Sales Consultants get
-- seven metrics, Telecallers Enquiry only:
--
--   ENQUIRY     consultant: leads assigned or handed to them in the month
--               telecaller: leads they transferred to Sales in the month
--   BOOKING     bookings made (not cancelled)
--   RETAIL      bookings fully paid: non-voided payments reach the quotation price
--               (bookings.total_value), counted in the month of the clearing payment
--   TEST_DRIVE  test drives completed
--   EXCHANGE    exchange cases accepted, credited to the booking's consultant
--   FINANCE     loans disbursed on the consultant's bookings
--   INSURANCE   policies issued on the consultant's bookings
--
-- get_staff_target_report shows target against actual, read-only, to the Team Manager
-- (their teams), Sales Manager and GM (their branches), Client Admin and Business Owner
-- (the dealership), and to a Sales Consultant or Telecaller for their own row. A
-- Telecaller's row also shows where the leads they transferred stand now.
--
-- Targets are rows in public.targets with user_id set, one per (person, metric, month).

select set_config('request.jwt.claims', '{"role":"service_role"}', true);

insert into public.permissions (permission_key, module, description) values
  ('target.assign', 'sales',
   'Set monthly targets for the Sales Consultants and Telecallers in the teams the user manages')
on conflict (permission_key) do nothing;

create function app_private.apply_default_target_permissions()
returns trigger
language plpgsql security definer set search_path to ''
as $$
begin
  if new.organization_id is null or not new.system_role then
    return new;
  end if;
  insert into public.role_permissions (role_id, permission_id)
  select new.id, p.id
  from public.permissions p
  where new.role_key in ('team_manager', 'showroom_manager')
    and p.permission_key = 'target.assign'
  on conflict do nothing;
  return new;
end;
$$;

create trigger roles_apply_default_target_permissions
  after insert or update of role_key, system_role on public.roles
  for each row execute function app_private.apply_default_target_permissions();

insert into public.role_permissions (role_id, permission_id)
select r.id, p.id
from public.roles r
join public.permissions p on p.permission_key = 'target.assign'
where r.system_role and r.role_key in ('team_manager', 'showroom_manager')
on conflict do nothing;

select set_config('request.jwt.claims', '', true);

create unique index if not exists targets_staff_month_key
  on public.targets (organization_id, user_id, metric, period_start)
  where user_id is not null;

-- The teams whose people the caller may see targets for. A Team Manager reads the teams
-- they manage; everyone else above them reads the teams in branches they can open.
create function app_private.staff_target_team_ids(
  target_organization_id uuid,
  target_user_id uuid,
  target_role_key text
)
returns uuid[]
language plpgsql stable security definer set search_path to ''
as $$
begin
  return (
    select coalesce(array_agg(team_row.id order by team_row.id), array[]::uuid[])
    from public.teams team_row
    where team_row.organization_id = target_organization_id
      and team_row.active
      and case
        when target_role_key = 'team-manager' then
          team_row.manager_id = target_user_id
          and app_private.can_access_team(target_organization_id, team_row.id)
        when target_role_key in ('showroom-manager', 'gm-sales', 'client-admin', 'business-owner') then
          app_private.can_access_branch(target_organization_id, team_row.branch_id)
        else false
      end
  );
end;
$$;

revoke all on function app_private.staff_target_team_ids(uuid, uuid, text) from public;

create function public.save_staff_targets(
  target_month date,
  target_rows jsonb,
  target_request_id uuid
)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  access_context jsonb := public.get_access_context();
  actor_id uuid := auth.uid();
  current_organization_id uuid;
  role_key text;
  team_ids uuid[];
  month_start date;
  month_end date;
  this_month date := date_trunc('month', timezone('Asia/Kolkata', now()))::date;
  entry jsonb;
  entry_metric text;
  entry_value numeric;
  entry_user uuid;
  member record;
  previous numeric;
  changes jsonb := '[]'::jsonb;
begin
  if actor_id is null
    or access_context->>'destination' <> 'CRM'
    or access_context->>'organization_id' is null
  then
    raise exception using errcode = '42501', message = 'STAFF_TARGET_ACCESS_REQUIRED';
  end if;
  current_organization_id := (access_context->>'organization_id')::uuid;
  role_key := access_context->>'role_key';
  if role_key not in ('team-manager', 'showroom-manager')
    or not app_private.has_permission(current_organization_id, 'target.assign')
  then
    raise exception using errcode = '42501', message = 'STAFF_TARGET_ASSIGN_REQUIRED';
  end if;

  if target_month is null or target_request_id is null
    or jsonb_typeof(target_rows) is distinct from 'array'
    or jsonb_array_length(target_rows) = 0
    or jsonb_array_length(target_rows) > 700
  then
    raise exception using errcode = '22023', message = 'INVALID_STAFF_TARGETS';
  end if;
  month_start := date_trunc('month', target_month)::date;
  month_end := (month_start + interval '1 month' - interval '1 day')::date;
  -- Last month can still be corrected; a year ahead is the furthest plan.
  if month_start < (this_month - interval '1 month')::date
    or month_start > (this_month + interval '12 months')::date
  then
    raise exception using errcode = '22023', message = 'STAFF_TARGET_MONTH_OUT_OF_RANGE';
  end if;

  team_ids := app_private.staff_target_team_ids(current_organization_id, actor_id, role_key);

  for entry in select value from jsonb_array_elements(target_rows) loop
    entry_metric := upper(coalesce(entry->>'metric', ''));
    if entry_metric not in ('ENQUIRY', 'BOOKING', 'RETAIL', 'TEST_DRIVE', 'EXCHANGE', 'FINANCE', 'INSURANCE')
      or coalesce(entry->>'user_id', '') !~ '^[0-9a-fA-F-]{36}$'
      or jsonb_typeof(entry->'value') is distinct from 'number'
    then
      raise exception using errcode = '22023', message = 'INVALID_STAFF_TARGETS';
    end if;
    entry_value := (entry->>'value')::numeric;
    if entry_value < 0 or entry_value > 100000 or entry_value <> trunc(entry_value) then
      raise exception using errcode = '22023', message = 'INVALID_STAFF_TARGET_VALUE';
    end if;
    entry_user := (entry->>'user_id')::uuid;

    -- A person on two teams is a consultant if either membership says so.
    select member_row.team_id, member_row.member_type, team_row.branch_id
    into member
    from public.team_members member_row
    join public.teams team_row
      on team_row.id = member_row.team_id
     and team_row.organization_id = member_row.organization_id
    join public.profiles profile_row
      on profile_row.id = member_row.user_id
     and profile_row.organization_id = member_row.organization_id
    where member_row.organization_id = current_organization_id
      and member_row.user_id = entry_user
      and member_row.active
      and profile_row.active
      and member_row.team_id = any(team_ids)
      and member_row.member_type in ('SALES_CONSULTANT', 'TELECALLER_BDC')
    order by (member_row.member_type = 'SALES_CONSULTANT') desc, member_row.team_id
    limit 1;
    if not found then
      raise exception using errcode = '42501', message = 'STAFF_TARGET_USER_OUT_OF_SCOPE';
    end if;
    if member.member_type = 'TELECALLER_BDC' and entry_metric <> 'ENQUIRY' then
      raise exception using errcode = '22023', message = 'TELECALLER_TARGET_ENQUIRY_ONLY';
    end if;

    select target_row.target_value into previous
    from public.targets target_row
    where target_row.organization_id = current_organization_id
      and target_row.user_id = entry_user
      and target_row.metric = entry_metric
      and target_row.period_start = month_start;

    if entry_value = 0 then
      delete from public.targets target_row
      where target_row.organization_id = current_organization_id
        and target_row.user_id = entry_user
        and target_row.metric = entry_metric
        and target_row.period_start = month_start;
    else
      insert into public.targets (
        organization_id, branch_id, team_id, user_id, metric,
        period_start, period_end, target_value, assigned_by
      ) values (
        current_organization_id, member.branch_id, member.team_id, entry_user, entry_metric,
        month_start, month_end, entry_value, actor_id
      )
      on conflict (organization_id, user_id, metric, period_start) where user_id is not null
      do update set target_value = excluded.target_value,
        period_end = excluded.period_end,
        branch_id = excluded.branch_id,
        team_id = excluded.team_id,
        assigned_by = excluded.assigned_by;
    end if;

    if previous is distinct from nullif(entry_value, 0) then
      changes := changes || jsonb_build_object(
        'user_id', entry_user, 'metric', entry_metric,
        'from', previous, 'to', nullif(entry_value, 0)
      );
    end if;
  end loop;

  if jsonb_array_length(changes) > 0 then
    insert into public.audit_logs (
      organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
    ) values (
      current_organization_id, actor_id, 'target.staff_set', 'target', month_start::text,
      target_request_id, jsonb_build_object('month', month_start, 'changes', changes)
    );
  end if;

  return jsonb_build_object('month', month_start, 'changed', jsonb_array_length(changes));
end;
$$;

revoke all on function public.save_staff_targets(date, jsonb, uuid) from public, anon;
grant execute on function public.save_staff_targets(date, jsonb, uuid) to authenticated;

create function public.get_staff_target_report(
  target_month date default null,
  target_branch_id uuid default null,
  target_team_id uuid default null,
  target_timezone text default 'Asia/Kolkata'
)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
declare
  access_context jsonb := public.get_access_context();
  actor_id uuid := auth.uid();
  current_organization_id uuid;
  role_key text;
  own_only boolean;
  scope_team_ids uuid[];
  team_ids uuid[];
  month_start date;
  range_start timestamptz;
  range_end timestamptz;
  can_edit boolean;
  branch_options jsonb;
  team_options jsonb;
  result jsonb;
begin
  if actor_id is null
    or access_context->>'destination' <> 'CRM'
    or access_context->>'organization_id' is null
  then
    raise exception using errcode = '42501', message = 'STAFF_TARGET_ACCESS_REQUIRED';
  end if;
  if target_timezone is distinct from 'Asia/Kolkata' and target_timezone is distinct from 'UTC' then
    raise exception using errcode = '22023', message = 'INVALID_STAFF_TARGET_QUERY';
  end if;
  current_organization_id := (access_context->>'organization_id')::uuid;
  role_key := access_context->>'role_key';
  own_only := role_key in ('sales-consultant', 'telecaller');
  if not own_only and role_key not in (
    'team-manager', 'showroom-manager', 'gm-sales', 'client-admin', 'business-owner'
  ) then
    raise exception using errcode = '42501', message = 'STAFF_TARGET_ACCESS_REQUIRED';
  end if;

  month_start := date_trunc('month', coalesce(target_month, timezone(target_timezone, now())::date))::date;
  range_start := timezone(target_timezone, month_start::timestamp);
  range_end := timezone(target_timezone, (month_start + interval '1 month')::timestamp);

  if own_only then
    select coalesce(array_agg(distinct member_row.team_id), array[]::uuid[])
    into scope_team_ids
    from public.team_members member_row
    where member_row.organization_id = current_organization_id
      and member_row.user_id = actor_id
      and member_row.active;
  else
    scope_team_ids := app_private.staff_target_team_ids(current_organization_id, actor_id, role_key);
  end if;

  select coalesce(array_agg(team_row.id order by team_row.id), array[]::uuid[])
  into team_ids
  from public.teams team_row
  where team_row.id = any(scope_team_ids)
    and (target_branch_id is null or team_row.branch_id = target_branch_id)
    and (target_team_id is null or team_row.id = target_team_id);

  if (target_branch_id is not null or target_team_id is not null) and cardinality(team_ids) = 0 then
    raise exception using errcode = '42501', message = 'STAFF_TARGET_SCOPE_DENIED';
  end if;

  can_edit := role_key in ('team-manager', 'showroom-manager')
    and app_private.has_permission(current_organization_id, 'target.assign');

  select coalesce(jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name)
      order by lower(branch_row.name), branch_row.id), '[]'::jsonb)
  into branch_options
  from public.branches branch_row
  where branch_row.organization_id = current_organization_id
    and exists (
      select 1 from public.teams team_row
      where team_row.id = any(scope_team_ids) and team_row.branch_id = branch_row.id
    );

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', team_row.id, 'name', team_row.name, 'branch_id', team_row.branch_id)
      order by lower(team_row.name), team_row.id), '[]'::jsonb)
  into team_options
  from public.teams team_row
  where team_row.id = any(scope_team_ids);

  with members as materialized (
    select distinct on (member_row.user_id)
      member_row.user_id,
      member_row.team_id,
      case when member_row.member_type = 'SALES_CONSULTANT' then 'SALES_CONSULTANT'
           else 'TELECALLER' end as kind,
      profile_row.full_name,
      team_row.name as team_name,
      team_row.branch_id,
      branch_row.name as branch_name
    from public.team_members member_row
    join public.profiles profile_row
      on profile_row.id = member_row.user_id
     and profile_row.organization_id = member_row.organization_id
    join public.teams team_row
      on team_row.id = member_row.team_id
    join public.branches branch_row
      on branch_row.id = team_row.branch_id
    where member_row.organization_id = current_organization_id
      and member_row.team_id = any(team_ids)
      and member_row.active
      and profile_row.active
      and member_row.member_type in ('SALES_CONSULTANT', 'TELECALLER_BDC')
      and (not own_only or member_row.user_id = actor_id)
    order by member_row.user_id, (member_row.member_type = 'SALES_CONSULTANT') desc, member_row.team_id
  ), set_targets as (
    select target_row.user_id, target_row.metric, sum(target_row.target_value) as value
    from public.targets target_row
    join members on members.user_id = target_row.user_id
    where target_row.organization_id = current_organization_id
      and target_row.period_start = month_start
      and target_row.metric in ('ENQUIRY', 'BOOKING', 'RETAIL', 'TEST_DRIVE', 'EXCHANGE', 'FINANCE', 'INSURANCE')
    group by target_row.user_id, target_row.metric
  ), handoffs as materialized (
    select handoff.telecaller_id, handoff.lead_id, handoff.stage_bucket
    from app_private.sales_handoff_rows(
      current_organization_id, null, null, null, range_start, range_end
    ) handoff
    join members on members.user_id = handoff.telecaller_id and members.kind = 'TELECALLER'
  ), paid_bookings as (
    select booking_row.id, booking_row.assigned_user_id, booking_row.lead_id
    from public.bookings booking_row
    join lateral (
      select sum(payment_row.amount) as paid, max(payment_row.received_at) as cleared_at
      from public.booking_payments payment_row
      where payment_row.organization_id = current_organization_id
        and payment_row.booking_id = booking_row.id
        and payment_row.deleted_at is null
    ) payment on true
    where booking_row.organization_id = current_organization_id
      and booking_row.deleted_at is null
      and booking_row.status <> 'CANCELLED'
      and booking_row.total_value is not null
      and booking_row.total_value > 0
      and payment.paid >= booking_row.total_value
      and payment.cleared_at >= range_start
      and payment.cleared_at < range_end
  ), actuals as (
    -- Consultant enquiries: leads assigned or handed to them this month.
    select assignment_row.assigned_user_id as user_id, 'ENQUIRY' as metric,
      count(distinct assignment_row.lead_id) as value
    from public.lead_assignments assignment_row
    join members on members.user_id = assignment_row.assigned_user_id and members.kind = 'SALES_CONSULTANT'
    where assignment_row.organization_id = current_organization_id
      and assignment_row.created_at >= range_start
      and assignment_row.created_at < range_end
    group by assignment_row.assigned_user_id
    union all
    -- Telecaller enquiries: leads they transferred to Sales this month.
    select handoffs.telecaller_id, 'ENQUIRY', count(distinct handoffs.lead_id)
    from handoffs
    group by handoffs.telecaller_id
    union all
    select booking_row.assigned_user_id, 'BOOKING', count(*)
    from public.bookings booking_row
    join members on members.user_id = booking_row.assigned_user_id
    where booking_row.organization_id = current_organization_id
      and booking_row.deleted_at is null
      and booking_row.status <> 'CANCELLED'
      and booking_row.created_at >= range_start
      and booking_row.created_at < range_end
    group by booking_row.assigned_user_id
    union all
    select paid_bookings.assigned_user_id, 'RETAIL', count(*)
    from paid_bookings
    join members on members.user_id = paid_bookings.assigned_user_id
    group by paid_bookings.assigned_user_id
    union all
    select drive_row.assigned_user_id, 'TEST_DRIVE', count(*)
    from public.test_drives drive_row
    join members on members.user_id = drive_row.assigned_user_id
    where drive_row.organization_id = current_organization_id
      and drive_row.status = 'COMPLETED'
      and drive_row.completed_at >= range_start
      and drive_row.completed_at < range_end
    group by drive_row.assigned_user_id
    union all
    select credited.user_id, 'EXCHANGE', count(*)
    from (
      select coalesce(booking_row.assigned_user_id, exchange_row.created_by) as user_id
      from public.exchange_cases exchange_row
      left join public.bookings booking_row
        on booking_row.id = exchange_row.booking_id
       and booking_row.organization_id = exchange_row.organization_id
      where exchange_row.organization_id = current_organization_id
        and exchange_row.deleted_at is null
        and exchange_row.status = 'ACCEPTED'
        and exchange_row.updated_at >= range_start
        and exchange_row.updated_at < range_end
    ) credited
    join members on members.user_id = credited.user_id
    group by credited.user_id
    union all
    select booking_row.assigned_user_id, 'FINANCE', count(*)
    from public.finance_cases finance_row
    join public.bookings booking_row
      on booking_row.id = finance_row.booking_id
     and booking_row.organization_id = finance_row.organization_id
    join members on members.user_id = booking_row.assigned_user_id
    where finance_row.organization_id = current_organization_id
      and finance_row.deleted_at is null
      and finance_row.status = 'DISBURSED'
      and finance_row.disbursed_at >= range_start
      and finance_row.disbursed_at < range_end
    group by booking_row.assigned_user_id
    union all
    select booking_row.assigned_user_id, 'INSURANCE', count(*)
    from public.insurance_cases insurance_row
    join public.bookings booking_row
      on booking_row.id = insurance_row.booking_id
     and booking_row.organization_id = insurance_row.organization_id
    join members on members.user_id = booking_row.assigned_user_id
    where insurance_row.organization_id = current_organization_id
      and insurance_row.deleted_at is null
      and insurance_row.status = 'POLICY_ISSUED'
      and insurance_row.updated_at >= range_start
      and insurance_row.updated_at < range_end
    group by booking_row.assigned_user_id
  ), handoff_stats as (
    select handoffs.telecaller_id as user_id,
      count(distinct handoffs.lead_id) as transferred,
      count(distinct handoffs.lead_id) filter (where handoffs.stage_bucket in ('WITH_SALES', 'FOLLOW_UP')) as with_sales,
      count(distinct handoffs.lead_id) filter (where handoffs.stage_bucket = 'TEST_DRIVE') as test_drive,
      count(distinct handoffs.lead_id) filter (where handoffs.stage_bucket = 'QUOTATION') as quotation,
      count(distinct handoffs.lead_id) filter (where handoffs.stage_bucket = 'BOOKED') as booked,
      count(distinct handoffs.lead_id) filter (where handoffs.stage_bucket = 'LOST') as lost,
      count(distinct handoffs.lead_id) filter (where exists (
        select 1
        from public.bookings booking_row
        join lateral (
          select sum(payment_row.amount) as paid
          from public.booking_payments payment_row
          where payment_row.organization_id = current_organization_id
            and payment_row.booking_id = booking_row.id
            and payment_row.deleted_at is null
        ) payment on true
        where booking_row.organization_id = current_organization_id
          and booking_row.lead_id = handoffs.lead_id
          and booking_row.deleted_at is null
          and booking_row.status <> 'CANCELLED'
          and booking_row.total_value > 0
          and payment.paid >= booking_row.total_value
      )) as retailed
    from handoffs
    group by handoffs.telecaller_id
  ), people as (
    select members.*,
      (
        select coalesce(jsonb_object_agg(metric_name, jsonb_build_object(
          'target', coalesce(set_targets.value, 0),
          'actual', coalesce(actual_sum.value, 0)
        )), '{}'::jsonb)
        from unnest(case when members.kind = 'TELECALLER' then array['ENQUIRY']
          else array['ENQUIRY', 'BOOKING', 'RETAIL', 'TEST_DRIVE', 'EXCHANGE', 'FINANCE', 'INSURANCE'] end) metric_name
        left join set_targets
          on set_targets.user_id = members.user_id and set_targets.metric = metric_name
        left join lateral (
          select sum(actuals.value) as value from actuals
          where actuals.user_id = members.user_id and actuals.metric = metric_name
        ) actual_sum on true
      ) as metrics,
      handoff_stats.transferred, handoff_stats.with_sales, handoff_stats.test_drive,
      handoff_stats.quotation, handoff_stats.booked, handoff_stats.lost, handoff_stats.retailed
    from members
    left join handoff_stats on handoff_stats.user_id = members.user_id
  )
  select jsonb_build_object(
    'month', to_char(month_start, 'YYYY-MM'),
    'can_edit', can_edit,
    'own_only', own_only,
    'branches', branch_options,
    'teams', team_options,
    'people', coalesce(jsonb_agg(jsonb_build_object(
      'user_id', people.user_id,
      'full_name', people.full_name,
      'kind', people.kind,
      'team_id', people.team_id,
      'team_name', people.team_name,
      'branch_id', people.branch_id,
      'branch_name', people.branch_name,
      'metrics', people.metrics,
      'handoffs', case when people.kind = 'TELECALLER' then jsonb_build_object(
        'transferred', coalesce(people.transferred, 0),
        'with_sales', coalesce(people.with_sales, 0),
        'test_drive', coalesce(people.test_drive, 0),
        'quotation', coalesce(people.quotation, 0),
        'booked', coalesce(people.booked, 0),
        'retailed', coalesce(people.retailed, 0),
        'lost', coalesce(people.lost, 0)
      ) end
    ) order by lower(people.branch_name), lower(people.team_name), people.kind, lower(people.full_name), people.user_id), '[]'::jsonb)
  )
  into result
  from people;

  return result;
end;
$$;

revoke all on function public.get_staff_target_report(date, uuid, uuid, text) from public, anon;
grant execute on function public.get_staff_target_report(date, uuid, uuid, text) to authenticated;
