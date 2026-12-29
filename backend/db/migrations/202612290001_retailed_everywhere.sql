-- Retailed and amounts beside Bookings for every sales role (owner review 2026-12-29).
-- One rule, the one the staff targets already used: a car is retailed when the payments recorded on its
-- booking reach the quotation price, on the day the last of them came in.
create index if not exists booking_payments_received_idx
  on public.booking_payments (organization_id, received_at) where deleted_at is null;

create or replace function app_private.retail_rows(target_organization_id uuid, range_start timestamptz, range_end timestamptz)
returns table (booking_id uuid, branch_id uuid, team_id uuid, assigned_user_id uuid, lead_id uuid, value numeric, retailed_at timestamptz)
language plpgsql stable security definer set search_path to '' as $$
#variable_conflict use_column
begin
  return query
  select b.id, b.branch_id, b.team_id, b.assigned_user_id, b.lead_id, b.total_value, paid.last_at
  from (
    select distinct p.booking_id as id from public.booking_payments p
    where p.organization_id = target_organization_id and p.deleted_at is null
      and p.received_at >= range_start and p.received_at < range_end
  ) recent
  join public.bookings b on b.id = recent.id and b.organization_id = target_organization_id
    and b.deleted_at is null and b.status <> 'CANCELLED' and b.total_value > 0
  join lateral (
    select sum(p.amount) as total, max(p.received_at) as last_at from public.booking_payments p
    where p.organization_id = target_organization_id and p.booking_id = b.id and p.deleted_at is null
  ) paid on paid.total >= b.total_value and paid.last_at >= range_start and paid.last_at < range_end;
end $$;
revoke all on function app_private.retail_rows(uuid, timestamptz, timestamptz) from public, anon, authenticated;

-- Team Performance (Team Manager) and Performance (Sales Manager).
select app_private.patch_function('public.get_team_manager_performance(integer,text,uuid)',
$a$      count(*)::bigint as bookings
    from public.bookings booking_row$a$,
$b$      count(*)::bigint as bookings,
      coalesce(sum(coalesce(booking_row.total_value, booking_row.booking_amount)), 0)::numeric as booking_value
    from public.bookings booking_row$b$,
$a$  ), member_stats as ($a$,
$b$  ), retail_stats as (
    select retail_row.assigned_user_id as user_id, count(*)::bigint as retailed, coalesce(sum(retail_row.value), 0)::numeric as retail_value
    from app_private.retail_rows(current_organization_id, range_start, range_end) retail_row
    join members member_row on member_row.user_id = retail_row.assigned_user_id and member_row.team_id = retail_row.team_id
    where can_view_bookings
    group by retail_row.assigned_user_id
  ), member_stats as ($b$,
$a$      coalesce(booking_row.bookings, 0)::bigint as bookings
    from members member_row$a$,
$b$      coalesce(booking_row.bookings, 0)::bigint as bookings,
      coalesce(booking_row.booking_value, 0)::numeric as booking_value,
      coalesce(retail_row.retailed, 0)::bigint as retailed,
      coalesce(retail_row.retail_value, 0)::numeric as retail_value
    from members member_row
    left join retail_stats retail_row on retail_row.user_id = member_row.user_id$b$,
$a$      'bookings', member_row.bookings,$a$,
$b$      'bookings', member_row.bookings,
      'booking_value', member_row.booking_value,
      'retailed', member_row.retailed,
      'retail_value', member_row.retail_value,$b$,
$a$      coalesce(sum(member_row.bookings), 0)::bigint as bookings
$a$,
$b$      coalesce(sum(member_row.bookings), 0)::bigint as bookings,
      coalesce(sum(member_row.booking_value), 0)::numeric as booking_value,
      coalesce(sum(member_row.retailed), 0)::bigint as retailed,
      coalesce(sum(member_row.retail_value), 0)::numeric as retail_value
$b$,
$a$      'bookings', total_row.bookings,$a$,
$b$      'bookings', total_row.bookings,
      'booking_value', total_row.booking_value,
      'retailed', total_row.retailed,
      'retail_value', total_row.retail_value,$b$);

-- Sales Teams and the Sales Manager dashboard's team overview.
select app_private.patch_function('public.get_showroom_sales_team_workspace(integer,integer,integer,text,uuid)',
$a$    ), target_stats as ($a$,
$b$    ), retail_stats as (
      select retail_row.assigned_user_id as user_id, count(*)::bigint as retailed
      from app_private.retail_rows(current_organization_id, range_start, range_end) retail_row
      where can_view_bookings and retail_row.branch_id = resolved_branch_id
      group by retail_row.assigned_user_id
    ), target_stats as ($b$,
$a$        coalesce(booking_row.sales_value, 0)::numeric as sales_value,$a$,
$b$        coalesce(booking_row.sales_value, 0)::numeric as sales_value,
        coalesce(retail_row.retailed, 0)::bigint as retailed,$b$,
$a$      left join target_stats target_row on target_row.user_id = member_row.user_id$a$,
$b$      left join target_stats target_row on target_row.user_id = member_row.user_id
      left join retail_stats retail_row on retail_row.user_id = member_row.user_id$b$,
$a$        'bookings', (select coalesce(sum(bookings), 0) from rows),$a$,
$b$        'bookings', (select coalesce(sum(bookings), 0) from rows),
        'retailed', (select coalesce(sum(retailed), 0) from rows),
        'sales_value', (select coalesce(sum(sales_value), 0) from rows),$b$,
$a$'bookings', bookings, 'sales_value', sales_value,$a$,
$b$'bookings', bookings, 'retailed', retailed, 'sales_value', sales_value,$b$);

-- The dashboard every manager opens: bookings already counted this month, now what was retailed too.
select app_private.patch_function('app_private.tenant_performance_dashboard(integer,text,boolean)',
$a$  booking_month_value numeric := 0;$a$,
$b$  booking_month_value numeric := 0;
  retail_month_count bigint := 0;
  retail_month_value numeric := 0;$b$,
$a$  if can_view_bookings then
    select
      count(*),
      coalesce($a$,
$b$  if can_view_bookings then
    select count(*), coalesce(sum(retail_row.value), 0) into retail_month_count, retail_month_value
    from app_private.retail_rows(current_organization_id, month_start, month_end) retail_row
    where booking_scope.organization_wide
      or retail_row.branch_id = any(booking_scope.branch_scope_ids)
      or retail_row.team_id = any(booking_scope.team_scope_ids)
      or (booking_scope.own_records and retail_row.assigned_user_id = auth.uid()
        and retail_row.branch_id = any(booking_scope.own_record_branch_ids));
    select
      count(*),
      coalesce($b$,
$a$      'booking_value_month', booking_month_value,$a$,
$b$      'booking_value_month', booking_month_value,
      'retailed_month', retail_month_count,
      'retail_value_month', retail_month_value,$b$);

-- GM Sales Analytics: showrooms, consultants and the totals.
select app_private.patch_function('public.get_gm_sales_analytics_workspace(integer,text)',
$a$      booking_row.lead_id,
      timezone(target_timezone, booking_row.created_at)::date as metric_day$a$,
$b$      booking_row.lead_id,
      coalesce(booking_row.total_value, booking_row.booking_amount, 0) as booking_value,
      timezone(target_timezone, booking_row.created_at)::date as metric_day$b$,
$a$  ), booking_rollups as materialized ($a$,
$b$  ), scoped_retail as materialized (
    select retail_row.branch_id, retail_row.assigned_user_id, retail_row.lead_id, retail_row.value
    from app_private.retail_rows(current_organization_id, range_start, range_end) retail_row
    join accessible_branches branch_row on branch_row.id = retail_row.branch_id
    where retail_row.branch_id = any(booking_branch_ids)
  ), retail_branch_stats as (
    select branch_id, count(*)::bigint as retailed, sum(value) as retail_value from scoped_retail group by branch_id
  ), retail_person_stats as (
    select branch_id, assigned_user_id, count(*)::bigint as retailed from scoped_retail group by branch_id, assigned_user_id
  ), value_branch_stats as (
    select branch_id, sum(booking_value) as booking_value from scoped_bookings group by branch_id
  ), value_person_stats as (
    select branch_id, assigned_user_id, sum(booking_value) as booking_value from scoped_bookings group by branch_id, assigned_user_id
  ), booking_rollups as materialized ($b$,
$a$      coalesce(lost_row.lost, 0)::bigint as lost
    from accessible_branches branch_row$a$,
$b$      coalesce(lost_row.lost, 0)::bigint as lost,
      coalesce(retail_row.retailed, 0)::bigint as retailed,
      coalesce(retail_row.retail_value, 0)::numeric as retail_value,
      coalesce(value_row.booking_value, 0)::numeric as booking_value
    from accessible_branches branch_row
    left join retail_branch_stats retail_row on retail_row.branch_id = branch_row.id
    left join value_branch_stats value_row on value_row.branch_id = branch_row.id$b$,
$a$      select lead_id, 'drive'::text as kind from scoped_drives$a$,
$b$      select lead_id, 'drive'::text as kind from scoped_drives
      union all select lead_id, 'retail' from scoped_retail$b$,
$a$      count(*) filter (where kind = 'booking')::bigint as bookings
$a$,
$b$      count(*) filter (where kind = 'booking')::bigint as bookings,
      count(*) filter (where kind = 'retail')::bigint as retailed
$b$,
$a$      coalesce(activity_row.bookings, 0)::bigint as bookings,$a$,
$b$      coalesce(activity_row.bookings, 0)::bigint as bookings,
      coalesce(activity_row.retailed, 0)::bigint as retailed,$b$,
$a$      coalesce(sum(bookings), 0)::bigint as bookings
    from branch_stats$a$,
$b$      coalesce(sum(bookings), 0)::bigint as bookings,
      coalesce(sum(booking_value), 0)::numeric as booking_value,
      coalesce(sum(retailed), 0)::bigint as retailed,
      coalesce(sum(retail_value), 0)::numeric as retail_value
    from branch_stats$b$,
$a$      'bookings', total_row.bookings,$a$,
$b$      'bookings', total_row.bookings,
      'booking_value', total_row.booking_value,
      'retailed', total_row.retailed,
      'retail_value', total_row.retail_value,$b$,
$a$          'lost', branch_row.lost,$a$,
$b$          'lost', branch_row.lost,
          'booking_value', branch_row.booking_value,
          'retailed', branch_row.retailed,
          'retail_value', branch_row.retail_value,$b$,
$a$          'bookings', consultant_row.bookings,$a$,
$b$          'bookings', consultant_row.bookings,
          'booking_value', coalesce((select v.booking_value from value_person_stats v
            where v.branch_id = consultant_row.branch_id and v.assigned_user_id = consultant_row.user_id), 0),
          'retailed', coalesce((select r.retailed from retail_person_stats r
            where r.branch_id = consultant_row.branch_id and r.assigned_user_id = consultant_row.user_id), 0),$b$,
$a$          'bookings', model_row.bookings,$a$,
$b$          'bookings', model_row.bookings,
          'retailed', model_row.retailed,$b$);

-- Business Owner: every showroom, day by day and month by month.
select app_private.patch_function('public.get_owner_overview(date,date,uuid)',
$a$      union all
      select 'collected', p.branch_id,$a$,
$b$      union all
      select measure.name, r.branch_id, r.retailed_at, case when measure.name = 'retailed' then 1 else r.value end
        from app_private.retail_rows(org, since, 'infinity') r cross join (values ('retailed'), ('retail_value')) measure(name)
        where r.branch_id = any(scope)
      union all
      select 'collected', p.branch_id,$b$);
select app_private.patch_function('public.get_owner_records(text,date,date,uuid,text,integer)',
$a$    when 'delivered' then $q$select b.id,$a$,
$b$    when 'retailed' then $q$select b.id, b.customer_id, c.full_name, b.booking_number, b.branch_id, b.assigned_user_id, r.retailed_at, r.value, b.status::text
      from app_private.retail_rows($1, $3, $4) r join public.bookings b on b.id = r.booking_id and b.organization_id = $1
      left join public.customers c on c.id = b.customer_id and c.organization_id = $1 where b.branch_id = any($2)$q$
    when 'delivered' then $q$select b.id,$b$);

-- Sales Consultant: the target tile looked for a metric called BOOKINGS, but targets are saved as BOOKING,
-- so it read 0% whatever the target was.
select app_private.patch_function('public.get_sales_consultant_dashboard_summary(text)',
$a$upper(target_row.metric) in ('BOOKINGS', 'SALES_BOOKINGS')$a$,
$b$upper(target_row.metric) in ('BOOKING', 'BOOKINGS', 'SALES_BOOKINGS')$b$,
$a$  booking_previous bigint := 0;$a$,
$b$  booking_previous bigint := 0;
  retail_current bigint := 0;
  retail_previous bigint := 0;$b$,
$a$    if can_view_insurance and can_view_bookings then$a$,
$b$    if can_view_bookings then
      select count(*) filter (where retail_row.retailed_at >= month_start), count(*) filter (where retail_row.retailed_at < month_start)
      into retail_current, retail_previous
      from app_private.retail_rows(current_organization_id, previous_month_start, month_end) retail_row
      where retail_row.assigned_user_id = current_user_id and retail_row.branch_id = any(allowed_branch_ids);
    end if;

    if can_view_insurance and can_view_bookings then$b$,
$a$      'target_achievement', jsonb_build_object($a$,
$b$      'retailed_month', jsonb_build_object(
        'value', retail_current,
        'change', app_private.dashboard_percent_change(retail_current, retail_previous),
        'comparison', 'LAST_MONTH'
      ),
      'target_achievement', jsonb_build_object($b$);
select app_private.patch_function('public.get_sales_consultant_performance(integer,text)',
$a$      'bookings', booking_row.booking_count,$a$,
$b$      'bookings', booking_row.booking_count,
      'booking_value', booking_row.booking_value,
      'retailed', (select count(*) from app_private.retail_rows(current_organization_id, range_start, range_end) retail_row
        where can_view_bookings and retail_row.assigned_user_id = current_user_id and retail_row.branch_id = any(allowed_branch_ids)),$b$,
$a$    select count(*)::bigint as booking_count
$a$,
$b$    select count(*)::bigint as booking_count,
      coalesce(sum(coalesce(booking_row.total_value, booking_row.booking_amount)), 0)::numeric as booking_value
$b$);

-- Marketing › Leads › Sources.
select app_private.patch_function('public.get_lead_analytics(text,date,date,uuid,text[])',
$a$        exists (select 1 from public.bookings booking_row where booking_row.lead_id = period.id
                and booking_row.deleted_at is null) as booking
      from period
    ), spend as ($a$,
$b$        exists (select 1 from public.bookings booking_row where booking_row.lead_id = period.id
                and booking_row.deleted_at is null) as booking,
        retail.lead_id is not null as retailed
      from period left join (select distinct r.lead_id from app_private.retail_rows(organization,
        range_from::timestamp at time zone 'Asia/Kolkata', 'infinity') r) retail on retail.lead_id = period.id
    ), spend as ($b$,
$a$        count(*) filter (where booking) as bookings,
        count(*) filter (where lifecycle_status = 'Lost') as lost,$a$,
$b$        count(*) filter (where booking) as bookings,
        count(*) filter (where retailed) as retailed,
        count(*) filter (where lifecycle_status = 'Lost') as lost,$b$,
$a$          'bookings', bookings, 'lost', lost,$a$,
$b$          'bookings', bookings, 'retailed', retailed, 'lost', lost,$b$);

-- "Test drives done" on the owner's pages counted the day a drive was planned for; it is the day it was finished.
select app_private.patch_function('public.get_owner_overview(date,date,uuid)',
$a$      select 'test_drives', d.branch_id, d.scheduled_at, 1 from public.test_drive_appointments d
        where d.organization_id = org and d.branch_id = any(scope) and d.status = 'COMPLETED' and d.scheduled_at >= since$a$,
$b$      select 'test_drives', d.branch_id, d.completed_at, 1 from public.test_drives d
        where d.organization_id = org and d.branch_id = any(scope) and d.status = 'COMPLETED' and d.completed_at >= since$b$);
select app_private.patch_function('public.get_owner_records(text,date,date,uuid,text,integer)',
$a$l.interested_model, d.branch_id, d.assigned_user_id, d.scheduled_at, null::numeric, d.status::text
      from public.test_drive_appointments d left join$a$,
$b$l.interested_model, d.branch_id, d.assigned_user_id, d.completed_at, null::numeric, d.status::text
      from public.test_drives d left join$b$,
$a$d.status = 'COMPLETED' and d.scheduled_at >= $3 and d.scheduled_at < $4$a$,
$b$d.status = 'COMPLETED' and d.completed_at >= $3 and d.completed_at < $4$b$);
select app_private.patch_function('public.get_owner_people(date,date,uuid)',
$a$from public.test_drive_appointments d, p where d.organization_id = org and d.branch_id = any(focus) and d.status = 'COMPLETED' and d.scheduled_at >= p.range_start and d.scheduled_at < p.range_end$a$,
$b$from public.test_drives d, p where d.organization_id = org and d.branch_id = any(focus) and d.status = 'COMPLETED' and d.completed_at >= p.range_start and d.completed_at < p.range_end$b$);
select app_private.patch_function('app_private.owner_daily_payload(uuid,date)',
$a$select t.scheduled_at::date as day from public.test_drive_appointments t where t.organization_id = org and t.status = 'COMPLETED' and t.scheduled_at >= target_day - 1 and t.scheduled_at < target_day + 1$a$,
$b$select t.completed_at::date as day from public.test_drives t where t.organization_id = org and t.status = 'COMPLETED' and t.completed_at >= target_day - 1 and t.completed_at < target_day + 1$b$);

-- Lead Source Performance (GM) and the marketing source list: cars paid in full, next to bookings.
select app_private.patch_function('public.get_marketing_workspace_page(text,text,integer,integer,text,text,date,date)',
$a$    ), source_rows as materialized (
      select lead_row.source as source, count(*) as leads,$a$,
$b$    ), retailed_leads as materialized (
      select distinct r.lead_id from app_private.retail_rows(current_organization_id, '-infinity', 'infinity') r where r.lead_id is not null
    ), source_rows as materialized (
      select lead_row.source as source, count(*) as leads,
        count(*) filter (where lead_row.id in (select lead_id from retailed_leads)) as retailed,$b$,
$a$'bookings', bookings, 'conversion', case when leads = 0$a$,
$b$'bookings', bookings, 'retailed', retailed, 'conversion', case when leads = 0$b$);

-- "Upi" read as a word in the owner's list of money received.
select app_private.patch_function('public.get_owner_records(text,date,date,uuid,text,integer)',
$a$initcap(replace(p.payment_mode, '_', ' '))$a$, $b$case when p.payment_mode in ('UPI', 'NEFT', 'RTGS', 'IMPS') then p.payment_mode else initcap(replace(p.payment_mode, '_', ' ')) end$b$);
