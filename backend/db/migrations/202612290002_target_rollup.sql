-- Targets roll up (owner review 2026-12-29): a Team Manager's target is the sum of the targets of their
-- Sales Consultants, a showroom's the sum of its teams', the dealership's the sum of its showrooms.

-- One showroom's target for a month, the same number on every page. While no consultant has a target, the
-- number the Client Admin planned for the showroom stands: the booking target first, then the car models' units.
create or replace function app_private.showroom_targets(target_organization_id uuid, target_month date)
returns table (branch_id uuid, booking numeric, retail numeric, test_drive numeric, planned boolean)
language plpgsql stable security definer set search_path to '' as $$
#variable_conflict use_column
begin
  return query
  with members as (
    select distinct on (m.user_id) m.user_id, t.branch_id
    from public.team_members m join public.teams t on t.id = m.team_id and t.active
    join public.profiles p on p.id = m.user_id and p.organization_id = target_organization_id and p.active
    where m.organization_id = target_organization_id and m.active and m.member_type = 'SALES_CONSULTANT'
    order by m.user_id, m.team_id
  ), summed as (
    select members.branch_id, sum(x.target_value) filter (where x.metric = 'BOOKING') as booking,
      sum(x.target_value) filter (where x.metric = 'RETAIL') as retail, sum(x.target_value) filter (where x.metric = 'TEST_DRIVE') as drives
    from members join public.targets x on x.user_id = members.user_id and x.organization_id = target_organization_id
      and x.period_start = target_month and x.metric in ('BOOKING', 'RETAIL', 'TEST_DRIVE')
    group by 1
  ), plan as (
    select x.branch_id, sum(x.target_value) filter (where upper(x.metric) in ('BOOKINGS', 'SALES_BOOKINGS')) as booking,
      sum(x.target_value) filter (where upper(x.metric) in ('TEST_DRIVES', 'TEST_DRIVE')) as drives
    from public.targets x where x.organization_id = target_organization_id and x.user_id is null and x.team_id is null
      and x.period_start <= target_month and x.period_end >= (target_month + interval '1 month')::date - 1
    group by 1
  ), cars as (
    select x.branch_id, sum(x.target_units)::numeric as units from public.branch_model_targets x
    where x.organization_id = target_organization_id and x.month = target_month group by 1
  )
  select b.id, coalesce(nullif(summed.booking, 0), nullif(plan.booking, 0), cars.units, 0), coalesce(summed.retail, 0),
    coalesce(nullif(summed.drives, 0), plan.drives, 0),
    coalesce(summed.booking, 0) = 0 and coalesce(nullif(plan.booking, 0), cars.units, 0) > 0
  from public.branches b left join summed on summed.branch_id = b.id left join plan on plan.branch_id = b.id left join cars on cars.branch_id = b.id
  where b.organization_id = target_organization_id and b.deleted_at is null;
end $$;
revoke all on function app_private.showroom_targets(uuid, date) from public, anon, authenticated;

-- The card on every sales dashboard. The people, their targets and who may see them come from
-- get_staff_target_report. What was achieved counts the whole team or showroom, so it equals the other tiles
-- on the page; work of people who are no longer in a team is one line of its own.
create or replace function public.get_target_progress(target_month date default null)
returns jsonb language plpgsql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  report jsonb := public.get_staff_target_report(target_month, null, null, 'Asia/Kolkata');
  context jsonb := public.get_access_context();
  actor uuid := auth.uid();
  org uuid := (context ->> 'organization_id')::uuid;
  role_name text := context ->> 'role_key';
  month_start date := ((report ->> 'month') || '-01')::date;
  month_end date := (month_start + interval '1 month')::date;
  sees_bookings boolean := app_private.has_permission(org, 'booking.view') or app_private.has_permission(org, 'booking.manage');
  level text := case when (report ->> 'own_only')::boolean then 'SELF' when role_name = 'team-manager' then 'PEOPLE'
    when role_name = 'showroom-manager' then 'TEAMS' else 'BRANCHES' end;
  team_ids uuid[] := array(select (x ->> 'id')::uuid from jsonb_array_elements(report -> 'teams') x);
  scope_ids uuid[];
begin
  if level in ('TEAMS', 'BRANCHES') then
    -- Every showroom the person may open, also one that has no target or no team yet.
    scope_ids := array(select b.id from public.branches b where b.organization_id = org and b.active and b.deleted_at is null
      and app_private.can_access_branch(org, b.id));
  end if;
  return (
    with people as materialized (
      select p.* from jsonb_to_recordset(report -> 'people') as p(user_id uuid, full_name text, kind text, team_id uuid, team_name text,
        branch_id uuid, metrics jsonb)
    ), counted as materialized (
      -- Consultants only; a telecaller's enquiries are the same leads handed on, so adding them would count twice.
      select people.*, case level when 'TEAMS' then team_id when 'BRANCHES' then branch_id else user_id end as row_id
      from people where kind = 'SALES_CONSULTANT' or level = 'SELF'
    ), listed as materialized (
      select c.user_id as id, c.full_name as name, c.team_name as detail from counted c where level in ('PEOPLE', 'SELF')
      union all
      select t.id, t.name, concat_ws(' · ', manager.full_name, case when cardinality(scope_ids) > 1 then b.name end)
      from public.teams t join public.branches b on b.id = t.branch_id left join public.profiles manager on manager.id = t.manager_id
      where level = 'TEAMS' and t.id = any(team_ids) and exists (select 1 from counted where counted.team_id = t.id)
      union all
      select b.id, b.name, null from public.branches b where level = 'BRANCHES' and b.id = any(scope_ids)
    ), done as materialized (
      select 'BOOKING' as metric, b.assigned_user_id as user_id, b.team_id, b.branch_id, coalesce(b.total_value, b.booking_amount, 0) as value
      from public.bookings b where b.organization_id = org and b.deleted_at is null and b.status <> 'CANCELLED'
        and b.created_at >= month_start and b.created_at < month_end
      union all
      select 'RETAIL', r.assigned_user_id, r.team_id, r.branch_id, r.value from app_private.retail_rows(org, month_start, month_end) r
      union all
      select 'TEST_DRIVE', d.assigned_user_id, d.team_id, d.branch_id, 0 from public.test_drives d
      where d.organization_id = org and d.status = 'COMPLETED' and d.completed_at >= month_start and d.completed_at < month_end
    ), placed as materialized (
      select done.metric, done.value, listed.id as row_id
      from done left join listed on listed.id = case level when 'TEAMS' then done.team_id when 'BRANCHES' then done.branch_id else done.user_id end
      where case level when 'SELF' then done.user_id = actor when 'PEOPLE' then done.team_id = any(team_ids) else done.branch_id = any(scope_ids) end
        and (sees_bookings or done.metric = 'TEST_DRIVE')
    ), goals as materialized (
      select counted.row_id, m.key as metric, sum((m.value ->> 'target')::numeric) as target, sum((m.value ->> 'actual')::numeric) as actual
      from counted cross join lateral jsonb_each(counted.metrics) m where level <> 'BRANCHES' or m.key not in ('BOOKING', 'RETAIL', 'TEST_DRIVE') group by 1, 2
      union all
      select s.branch_id, g.metric, g.target, 0 from app_private.showroom_targets(org, month_start) s
      cross join lateral (values ('BOOKING', s.booking), ('RETAIL', s.retail), ('TEST_DRIVE', s.test_drive)) g(metric, target)
      where level = 'BRANCHES' and s.branch_id = any(scope_ids)
    ), rows as (
      select listed.id, listed.name, listed.detail, (select count(*) from counted where counted.row_id = listed.id) as people from listed
      union all
      select null, 'Not in a team now', 'People who left or moved', 0 where exists (select 1 from placed where row_id is null)
    ), cells as materialized (
      select rows.id, k.metric,
        coalesce((select sum(goals.target) from goals where goals.row_id = rows.id and goals.metric = k.metric), 0) as target,
        case when k.metric in ('BOOKING', 'RETAIL', 'TEST_DRIVE') then (select count(*) from placed where placed.row_id is not distinct from rows.id and placed.metric = k.metric)::numeric
          else coalesce((select sum(goals.actual) from goals where goals.row_id = rows.id and goals.metric = k.metric), 0) end as actual,
        (select coalesce(sum(placed.value), 0) from placed where placed.row_id is not distinct from rows.id and placed.metric = k.metric) as value
      from rows cross join unnest(array['BOOKING', 'RETAIL', 'TEST_DRIVE', 'ENQUIRY']) k(metric)
    ), figures as (
      select id, jsonb_object_agg(metric, jsonb_build_object('target', target, 'actual', actual)) as metrics,
        sum(value) filter (where metric = 'BOOKING') as booking_value, sum(value) filter (where metric = 'RETAIL') as retail_value,
        sum(actual) filter (where metric = 'BOOKING') as booked
      from cells group by id
    )
    select jsonb_build_object(
      'month', report ->> 'month', 'level', level, 'kind', (select min(kind) from people where level = 'SELF'),
      'day', case when current_date >= month_end then month_end - month_start when current_date < month_start then 0 else current_date - month_start + 1 end,
      'days', month_end - month_start,
      'can_edit', coalesce((report ->> 'can_edit')::boolean, false),
      -- A number the Client Admin planned for a showroom, because no consultant there has a target yet.
      'planned', level = 'BRANCHES' and exists (select 1 from app_private.showroom_targets(org, month_start) s where s.planned and s.branch_id = any(scope_ids)),
      'booking_value', case when sees_bookings then coalesce((select sum(booking_value) from figures), 0) end,
      'retail_value', case when sees_bookings then coalesce((select sum(retail_value) from figures), 0) end,
      'totals', coalesce((select jsonb_object_agg(t.metric, jsonb_build_object('target', t.target, 'actual', t.actual))
        from (select cells.metric, sum(cells.target) as target, sum(cells.actual) as actual from cells group by 1) t), '{}'::jsonb),
      'telecallers', (select jsonb_build_object('target', sum((metrics -> 'ENQUIRY' ->> 'target')::numeric), 'actual', sum((metrics -> 'ENQUIRY' ->> 'actual')::numeric))
        from people where kind = 'TELECALLER' and level <> 'SELF' having count(*) > 0),
      'rows', coalesce((select jsonb_agg(jsonb_build_object('id', rows.id, 'name', rows.name, 'detail', nullif(rows.detail, ''), 'people', rows.people,
        'metrics', figures.metrics, 'booking_value', case when sees_bookings then figures.booking_value end, 'retail_value', case when sees_bookings then figures.retail_value end)
        order by rows.id is null, figures.booked desc, lower(rows.name), rows.id)
        from rows join figures on figures.id is not distinct from rows.id), '[]'::jsonb))
  );
end $$;
revoke all on function public.get_target_progress(date) from public, anon;
grant execute on function public.get_target_progress(date) to authenticated, service_role;

-- Showroom Targets, the GM's Targets and the Business Owner's month read the same showroom target.
select app_private.patch_function('public.get_showroom_target_workspace(date,uuid,text)',
$a$        'booking_target', (select booking_target from branch_target),$a$,
$b$        'booking_target', (select booking from showroom_target), 'planned', (select planned from showroom_target),
        'retail_target', (select retail from showroom_target),
        'retailed', (select count(*) from app_private.retail_rows(current_organization_id, range_start, range_end) r where r.branch_id = resolved_branch_id),$b$,
$a$        'drive_target', (select drive_target from branch_target),$a$,
$b$        'drive_target', (select test_drive from showroom_target),$b$,
$a$    ), monthly_actual as ($a$,
$b$    ), showroom_target as (
      select s.* from app_private.showroom_targets(current_organization_id, month_start) s where s.branch_id = resolved_branch_id
    ), monthly_actual as ($b$,
$a$        'sales_value', sales_value, 'bookings', bookings, 'test_drives', test_drives
      ) order by$a$,
$b$        'sales_value', sales_value, 'bookings', bookings, 'test_drives', test_drives,
        'booking_target', coalesce((select x.target_value from public.targets x where x.organization_id = current_organization_id
          and x.user_id = consultant_rows.user_id and x.metric = 'BOOKING' and x.period_start = month_start), 0)
      ) order by$b$);
select app_private.patch_function('public.get_gm_target_workspace(date,text)',
$a$        coalesce(target_row.booking_target, 0)::numeric as booking_target,$a$,
$b$        coalesce(shown.booking, 0)::numeric as booking_target,
        coalesce(shown.retail, 0)::numeric as retail_target,
        coalesce(retail_row.retailed, 0)::bigint as retailed,$b$,
$a$        coalesce(target_row.drive_target, 0)::numeric as drive_target,$a$,
$b$        coalesce(shown.test_drive, 0)::numeric as drive_target,$b$,
$a$      left join branch_targets target_row on target_row.branch_id = branch_row.id$a$,
$b$      left join branch_targets target_row on target_row.branch_id = branch_row.id
      left join app_private.showroom_targets(current_organization_id, month_start) shown on shown.branch_id = branch_row.id
      left join (select r.branch_id, count(*) as retailed from app_private.retail_rows(current_organization_id, range_start, range_end) r
        group by r.branch_id) retail_row on retail_row.branch_id = branch_row.id$b$,
$a$        'bookings', coalesce((select sum(bookings) from branch_rows), 0),$a$,
$b$        'bookings', coalesce((select sum(bookings) from branch_rows), 0),
        'retail_target', coalesce((select sum(retail_target) from branch_rows), 0),
        'retailed', coalesce((select sum(retailed) from branch_rows), 0),$b$,
$a$        'booking_target', booking_target, 'bookings', bookings,$a$,
$b$        'booking_target', booking_target, 'bookings', bookings, 'retail_target', retail_target, 'retailed', retailed,$b$);
select app_private.patch_function('public.get_owner_overview(date,date,uuid)',
$a$      select t.branch_id, sum(t.target_units)::integer as units from public.branch_model_targets t
      where t.organization_id = org and t.branch_id = any(scope) and t.month = month_start group by 1$a$,
$b$      select t.branch_id, t.booking::integer as units from app_private.showroom_targets(org, month_start) t where t.branch_id = any(scope)$b$);
-- A test-drive target is for drives finished, so what is compared with it is too (it was drives planned).
select app_private.patch_function('public.get_gm_target_workspace(date,text)',
$a$      from public.test_drive_appointments drive_row
      join accessible_branches branch_row on branch_row.id = drive_row.branch_id
      where drive_row.organization_id = current_organization_id
        and drive_row.status <> 'CANCELLED'
        and drive_row.scheduled_at >= range_start
        and drive_row.scheduled_at < range_end$a$,
$b$      from public.test_drives drive_row
      join accessible_branches branch_row on branch_row.id = drive_row.branch_id
      where drive_row.organization_id = current_organization_id
        and drive_row.status = 'COMPLETED'
        and drive_row.completed_at >= range_start
        and drive_row.completed_at < range_end$b$);
select app_private.patch_function('public.get_showroom_target_workspace(date,uuid,text)',
$a$      from public.test_drive_appointments drive_row
      where drive_row.organization_id = current_organization_id
        and drive_row.branch_id = resolved_branch_id
        and drive_row.status <> 'CANCELLED'
        and drive_row.scheduled_at >= range_start
        and drive_row.scheduled_at < range_end$a$,
$b$      from public.test_drives drive_row
      where drive_row.organization_id = current_organization_id
        and drive_row.branch_id = resolved_branch_id
        and drive_row.status = 'COMPLETED'
        and drive_row.completed_at >= range_start
        and drive_row.completed_at < range_end$b$);
