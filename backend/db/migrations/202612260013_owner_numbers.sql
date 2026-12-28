-- Business Owner: correct numbers, and only the people who run the dealership may read them.

create or replace function pg_temp.patch(fn regprocedure, mark text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text := pg_get_functiondef(fn);
begin
  if (length(body) - length(replace(body, mark, ''))) / length(mark) <> times then
    raise exception 'patch missed: % [%]', fn, left(mark, 60);
  end if;
  execute replace(body, mark, replacement);
end $$;

-- ------------------------------------------------------------------ who may read
-- These functions asked only for customer.view, which a telecaller and every desk have, so their
-- showroom's booking value could be read from the server.
create or replace function app_private.assert_owner_overview_access() returns uuid
language plpgsql stable security definer set search_path to '' as $$
declare current_organization_id uuid;
begin
  current_organization_id := app_private.current_tenant_organization();
  if auth.uid() is null or current_organization_id is null
    or not app_private.has_permission(current_organization_id, 'customer.view')
    or not exists (
      select 1 from public.user_role_assignments assignment_row
      join public.roles role_row on role_row.id = assignment_row.role_id
      where assignment_row.organization_id = current_organization_id
        and assignment_row.user_id = auth.uid() and assignment_row.active
        and role_row.role_key in ('business_owner', 'client_admin', 'system_administrator', 'gm_sales'))
  then
    raise exception using errcode = '42501', message = 'OWNER_OVERVIEW_ACCESS_REQUIRED';
  end if;
  return current_organization_id;
end $$;

-- ------------------------------------------------------------------ the existing pages
-- A cancelled delivery is not waiting, and a lead typed in by hand has no waiting time.
select pg_temp.patch('public.get_business_showroom_analytics(integer,text,uuid)',
  $m$delivery_row.status <> 'DELIVERED' as pending$m$,
  $m$delivery_row.status not in ('DELIVERED', 'CANCELLED') as pending$m$);
select pg_temp.patch('public.get_business_showroom_analytics(integer,text,uuid)',
  $m$filter (where first_contacted_at >= created_at))::bigint as response_minutes$m$,
  $m$filter (where first_contacted_at >= created_at and source <> 'Manual'))::bigint as response_minutes$m$);

-- "Delivered this month" counted any delivered booking edited this month, not the handover date.
select pg_temp.patch('public.get_sales_booking_workspace_page_legacy(text,text,integer,integer,text,text,uuid,date,date)',
  $m$where status = 'DELIVERED'
        and date_trunc('month', updated_at) = date_trunc('month', now()))$m$,
  $m$where status = 'DELIVERED'
        and exists (select 1 from public.delivery_cases handover where handover.organization_id = current_organization_id
          and handover.booking_id = searched_scope.id and handover.status = 'DELIVERED'
          and handover.delivered_at >= date_trunc('month', now())))$m$);

-- ------------------------------------------------------------------ one period, one comparison
-- This month so far is compared with the same days of last month; any other range with the same
-- number of days just before it. The year-ago range is the same dates one year back.
create or replace function app_private.owner_periods(target_from date, target_to date)
returns table (kind text, from_day date, to_day date, range_start timestamptz, range_end timestamptz)
language sql immutable set search_path to '' as $$
  with picked as (
    select target_from as f, target_to as t,
      date_trunc('month', target_from)::date = target_from
        and date_trunc('month', target_to) = date_trunc('month', target_from) as by_month,
      target_to = (date_trunc('month', target_to) + interval '1 month - 1 day')::date as whole_month
  ), rows as (
    select 1 as n, 'current'::text as kind, f, t from picked
    union all
    select 2, 'previous',
      case when by_month then (f - interval '1 month')::date else f - (t - f + 1) end,
      case when by_month and whole_month then f - 1
        when by_month then least((t - interval '1 month')::date, f - 1) else f - 1 end
    from picked
    union all
    select 3, 'last_year', (f - interval '1 year')::date, (t - interval '1 year')::date from picked
  )
  select kind, f, t, f::timestamp at time zone 'Asia/Kolkata', (t + 1)::timestamp at time zone 'Asia/Kolkata'
  from rows order by n
$$;

create or replace function app_private.owner_scope(target_from date, target_to date, target_branch_id uuid)
returns uuid[] language plpgsql stable security definer set search_path to '' as $$
declare
  current_organization_id uuid := app_private.assert_owner_overview_access();
  scope uuid[] := app_private.actor_branch_scope(current_organization_id);
begin
  if target_from is null or target_to is null or target_to < target_from or target_to - target_from > 400 then
    raise exception using errcode = '22023', message = 'INVALID_OVERVIEW_WINDOW';
  end if;
  if target_branch_id is not null and not (target_branch_id = any(scope)) then
    raise exception using errcode = '42501', message = 'SHOWROOM_OUT_OF_SCOPE';
  end if;
  return scope;
end $$;

-- ------------------------------------------------------------------ dashboard and showrooms
create or replace function public.get_owner_overview(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer
set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  scope uuid[] := app_private.owner_scope(target_from, target_to, target_branch_id);
  org uuid := app_private.current_tenant_organization();
  focus uuid[] := case when target_branch_id is null then scope else array[target_branch_id] end;
  month_start date := date_trunc('month', current_date)::date;
  month_days integer := extract(day from date_trunc('month', current_date) + interval '1 month - 1 day');
  trend_start date := (date_trunc('month', current_date) - interval '12 months')::date;
  since timestamptz := least(trend_start, (target_from - interval '1 year')::date)::timestamp at time zone 'Asia/Kolkata';
begin
  return (
    with periods as materialized (
      select * from app_private.owner_periods(target_from, target_to)
    ), events as materialized (
      -- One row per thing that happened, on the day it happened.
      select 'leads' as measure, l.branch_id, l.created_at as at, 1::numeric as value
        from public.leads l where l.organization_id = org and l.branch_id = any(scope) and l.deleted_at is null
          and l.created_at >= since
      union all
      select 'lost', l.branch_id, h.created_at, 1 from public.lead_stage_history h
        join public.leads l on l.id = h.lead_id and l.organization_id = org
        where h.organization_id = org and h.to_status = 'Lost' and h.created_at >= since and l.branch_id = any(scope) and l.deleted_at is null
      union all
      select 'test_drives', d.branch_id, d.scheduled_at, 1 from public.test_drive_appointments d
        where d.organization_id = org and d.branch_id = any(scope) and d.status = 'COMPLETED' and d.scheduled_at >= since
      union all
      select 'bookings', b.branch_id, b.created_at, 1 from public.bookings b
        where b.organization_id = org and b.branch_id = any(scope) and b.deleted_at is null and b.status <> 'CANCELLED' and b.created_at >= since
      union all
      select 'booking_value', b.branch_id, b.created_at, coalesce(b.total_value, b.booking_amount, 0) from public.bookings b
        where b.organization_id = org and b.branch_id = any(scope) and b.deleted_at is null and b.status <> 'CANCELLED' and b.created_at >= since
      union all
      select 'cancelled', b.branch_id, b.created_at, 1 from public.bookings b
        where b.organization_id = org and b.branch_id = any(scope) and b.deleted_at is null and b.status = 'CANCELLED' and b.created_at >= since
      union all
      select 'delivered', c.branch_id, c.delivered_at, 1 from public.delivery_cases c
        where c.organization_id = org and c.branch_id = any(scope) and c.deleted_at is null and c.status = 'DELIVERED'
          and c.delivered_at >= since
      union all
      select 'collected', p.branch_id, p.received_at, p.amount from public.booking_payments p
        where p.organization_id = org and p.branch_id = any(scope) and p.deleted_at is null and p.received_at >= since
    ), sums as materialized (
      select p.kind, e.branch_id, e.measure, sum(e.value) as value
      from events e join periods p on e.at >= p.range_start and e.at < p.range_end
      group by 1, 2, 3
    ), totals as (
      select p.kind, coalesce((select jsonb_object_agg(measure, value) from (
        select measure, sum(value) as value from sums s where s.kind = p.kind and s.branch_id = any(focus) group by measure) m), '{}'::jsonb) as measures
      from periods p
    ), series as (
      select d.day::date as day, coalesce(jsonb_object_agg(e.measure, e.value) filter (where e.measure is not null), '{}'::jsonb) as measures
      from generate_series(target_from, target_to, interval '1 day') d(day)
      left join (
        select (at at time zone 'Asia/Kolkata')::date as day, measure, sum(value) as value
        from events, periods p where p.kind = 'current' and at >= p.range_start and at < p.range_end and branch_id = any(focus)
        group by 1, 2) e on e.day = d.day
      group by d.day
    ), months as (
      select m.month::date as month, coalesce(jsonb_object_agg(e.measure, e.value) filter (where e.measure is not null), '{}'::jsonb) as measures
      from generate_series(trend_start, month_start, interval '1 month') m(month)
      left join (
        select date_trunc('month', at)::date as month, measure, sum(value) as value
        from events where at >= trend_start and branch_id = any(focus) group by 1, 2) e on e.month = m.month
      group by m.month
    ), cohort as materialized (
      -- The same leads from start to end. A lead that booked without a test drive still passed that point.
      select l.branch_id,
        (l.first_contacted_at is not null)::int as contacted,
        exists (select 1 from public.lead_assignments a where a.organization_id = org and a.lead_id = l.id and a.assignment_type = 'QUALIFIED')::int as sales,
        exists (select 1 from public.test_drive_appointments d where d.organization_id = org and d.lead_id = l.id and d.status = 'COMPLETED')::int as drive,
        exists (select 1 from public.quotations q where q.organization_id = org and q.lead_id = l.id and q.deleted_at is null)::int as quote,
        exists (select 1 from public.bookings b where b.organization_id = org and b.lead_id = l.id and b.deleted_at is null and b.status <> 'CANCELLED')::int as booked,
        exists (select 1 from public.bookings b where b.organization_id = org and b.lead_id = l.id and b.deleted_at is null and b.status = 'DELIVERED')::int as delivered,
        case when l.source <> 'Manual' and l.first_contacted_at >= l.created_at
          then extract(epoch from l.first_contacted_at - l.created_at) / 60 end as response
      from public.leads l, periods p
      where p.kind = 'current' and l.organization_id = org and l.branch_id = any(scope) and l.deleted_at is null
        and l.created_at >= p.range_start and l.created_at < p.range_end
    ), funnel as (
      select branch_id, count(*) as leads,
        sum(greatest(contacted, sales, drive, quote, booked)) as contacted,
        sum(greatest(sales, drive, quote, booked)) as sales,
        sum(greatest(drive, quote, booked)) as drive,
        sum(greatest(quote, booked)) as quote, sum(booked) as booked, sum(delivered) as delivered
      from cohort group by branch_id
    ), targets as (
      select t.branch_id, sum(t.target_units)::integer as units from public.branch_model_targets t
      where t.organization_id = org and t.branch_id = any(scope) and t.month = month_start group by 1
    ), month_booked as (
      select branch_id, sum(value)::integer as units from events
      where measure = 'bookings' and at >= month_start::timestamp at time zone 'Asia/Kolkata' group by 1
    ), branch_rows as (
      select b.id, b.name, b.code,
        (select coalesce(jsonb_object_agg(measure, value), '{}'::jsonb) from sums s where s.kind = 'current' and s.branch_id = b.id) as current,
        (select coalesce(jsonb_object_agg(measure, value), '{}'::jsonb) from sums s where s.kind = 'previous' and s.branch_id = b.id) as previous,
        coalesce(f.leads, 0) as cohort_leads, coalesce(f.booked, 0) as cohort_booked,
        (select round(percentile_cont(0.5) within group (order by c.response))::integer from cohort c where c.branch_id = b.id) as response_minutes,
        coalesce(t.units, 0) as target_units, coalesce(m.units, 0) as month_booked
      from public.branches b
      left join funnel f on f.branch_id = b.id left join targets t on t.branch_id = b.id left join month_booked m on m.branch_id = b.id
      where b.organization_id = org and b.id = any(scope) and b.deleted_at is null
    )
    select jsonb_build_object(
      'periods', (select jsonb_object_agg(kind, jsonb_build_object('from', from_day, 'to', to_day)) from periods),
      'branch_id', target_branch_id,
      'totals', (select jsonb_object_agg(kind, measures) from totals),
      'response_minutes', (select round(percentile_cont(0.5) within group (order by response))::integer from cohort where branch_id = any(focus)),
      'daily', (select jsonb_agg(jsonb_build_object('day', day) || measures order by day) from series),
      'months', (select jsonb_agg(jsonb_build_object('month', month) || measures order by month) from months),
      'funnel', (select jsonb_build_object('leads', coalesce(sum(leads), 0), 'contacted', coalesce(sum(contacted), 0), 'sales', coalesce(sum(sales), 0),
        'test_drive', coalesce(sum(drive), 0), 'quotation', coalesce(sum(quote), 0), 'booking', coalesce(sum(booked), 0), 'delivered', coalesce(sum(delivered), 0))
        from funnel where branch_id = any(focus)),
      'month', jsonb_build_object('start', month_start, 'day', extract(day from current_date)::integer, 'days', month_days,
        'target_units', (select coalesce(sum(target_units), 0) from branch_rows where id = any(focus)),
        'booked', (select coalesce(sum(month_booked), 0) from branch_rows where id = any(focus))),
      'branches', (select coalesce(jsonb_agg(jsonb_build_object('branch_id', id, 'branch', name, 'code', code, 'current', current, 'previous', previous,
        'cohort_leads', cohort_leads, 'cohort_booked', cohort_booked, 'response_minutes', response_minutes,
        'target_units', target_units, 'month_booked', month_booked) order by name), '[]'::jsonb) from branch_rows)
    )
  );
end $$;

-- ------------------------------------------------------------------ sales in detail
create or replace function public.get_owner_sales(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer
set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  scope uuid[] := app_private.owner_scope(target_from, target_to, target_branch_id);
  org uuid := app_private.current_tenant_organization();
  focus uuid[] := case when target_branch_id is null then scope else array[target_branch_id] end;
  range_start timestamptz := target_from::timestamp at time zone 'Asia/Kolkata';
  range_end timestamptz := (target_to + 1)::timestamp at time zone 'Asia/Kolkata';
  lost_start timestamptz := (date_trunc('month', target_to) - interval '5 months')::timestamp at time zone 'Asia/Kolkata';
begin
  return (
    with cohort as materialized (
      select l.id, coalesce(nullif(btrim(l.source), ''), 'Other') as source,
        coalesce(nullif(btrim(l.interested_model), ''), 'Not specified') as model,
        exists (select 1 from public.test_drive_appointments d where d.organization_id = org and d.lead_id = l.id and d.status = 'COMPLETED') as drive,
        exists (select 1 from public.bookings b where b.organization_id = org and b.lead_id = l.id and b.deleted_at is null and b.status <> 'CANCELLED') as booked,
        l.lifecycle_status = 'Lost' as lost
      from public.leads l
      where l.organization_id = org and l.branch_id = any(focus) and l.deleted_at is null
        and l.created_at >= range_start and l.created_at < range_end
    ), booked as materialized (
      select b.id, b.assigned_user_id, b.quotation_id, coalesce(b.total_value, b.booking_amount, 0) as value,
        coalesce(m.name, nullif(btrim(l.interested_model), ''), 'Not specified') as model
      from public.bookings b
      left join public.vehicle_variants v on v.id = b.variant_id and v.organization_id = org
      left join public.vehicle_models m on m.id = v.model_id and m.organization_id = org
      left join public.leads l on l.id = b.lead_id and l.organization_id = org
      where b.organization_id = org and b.branch_id = any(focus) and b.deleted_at is null and b.status <> 'CANCELLED'
        and b.created_at >= range_start and b.created_at < range_end
    ), discounts as materialized (
      select b.id, b.model, b.assigned_user_id, coalesce(-sum(least(i.adjustment, 0)), 0) as amount
      from booked b left join public.quotation_items i on i.organization_id = org and i.quotation_id = b.quotation_id
        and i.deleted_at is null and i.item_type = 'DISCOUNT'
      group by 1, 2, 3
    ), lost_rows as materialized (
      select date_trunc('month', h.created_at)::date as month, coalesce(nullif(btrim(l.lost_reason), ''), 'Not recorded') as reason, count(*) as n,
        count(*) filter (where h.created_at >= range_start and h.created_at < range_end) as in_period
      from public.lead_stage_history h join public.leads l on l.id = h.lead_id and l.organization_id = org
      where h.organization_id = org and h.to_status = 'Lost' and h.created_at >= lost_start and h.created_at < range_end
        and l.branch_id = any(focus) and l.deleted_at is null
      group by 1, 2
    ), people as (
      select b.assigned_user_id as user_id, count(*) as bookings, sum(b.value) as value from booked b group by 1
    ), overdue as materialized (
      select f.assigned_user_id as user_id, count(*) as n, max(current_date - (f.due_at at time zone 'Asia/Kolkata')::date) as oldest
      from public.followups f where f.organization_id = org and f.branch_id = any(focus) and f.status = 'OPEN' and f.due_at < now()
      group by 1
    )
    select jsonb_build_object(
      'sources', (select coalesce(jsonb_agg(to_jsonb(s) order by s.leads desc), '[]'::jsonb) from (
        select source as name, count(*) as leads, count(*) filter (where drive) as test_drives, count(*) filter (where booked) as bookings,
          count(*) filter (where lost) as lost from cohort group by source order by 2 desc limit 12) s),
      'models', (select coalesce(jsonb_agg(to_jsonb(s) order by s.leads desc), '[]'::jsonb) from (
        select model as name, count(*) as leads, count(*) filter (where drive) as test_drives, count(*) filter (where booked) as bookings,
          count(*) filter (where lost) as lost from cohort where model <> 'Not specified' group by model order by 2 desc limit 10) s),
      'models_missing', (select count(*) from cohort where model = 'Not specified'),
      'lost_reasons', (select coalesce(jsonb_agg(jsonb_build_object('name', reason, 'leads', n) order by n desc), '[]'::jsonb)
        from (select reason, sum(in_period) as n from lost_rows group by reason having sum(in_period) > 0 order by 2 desc limit 8) r),
      'lost_months', (select coalesce(jsonb_agg(jsonb_build_object('month', month, 'reason', reason, 'leads', n) order by month, n desc), '[]'::jsonb) from lost_rows),
      'consultants', (select coalesce(jsonb_agg(jsonb_build_object('user_id', p.user_id, 'name', coalesce(pr.full_name, 'Unassigned'),
        'bookings', p.bookings, 'value', p.value) order by p.bookings desc, p.value desc), '[]'::jsonb)
        from (select * from people order by bookings desc, value desc limit 10) p left join public.profiles pr on pr.id = p.user_id),
      'discounts', jsonb_build_object(
        'total', (select coalesce(sum(amount), 0) from discounts), 'cars', (select count(*) from discounts),
        'models', (select coalesce(jsonb_agg(to_jsonb(d) order by d.average desc), '[]'::jsonb) from (
          select model as name, count(*) as cars, round(avg(amount)) as average, sum(amount) as total from discounts group by model order by avg(amount) desc limit 8) d),
        'people', (select coalesce(jsonb_agg(to_jsonb(d) order by d.average desc), '[]'::jsonb) from (
          select coalesce(pr.full_name, 'Unassigned') as name, count(*) as cars, round(avg(x.amount)) as average, sum(x.amount) as total
          from discounts x left join public.profiles pr on pr.id = x.assigned_user_id group by 1 order by avg(x.amount) desc limit 8) d)),
      'overdue', jsonb_build_object('total', (select coalesce(sum(n), 0) from overdue),
        'people', (select coalesce(jsonb_agg(jsonb_build_object('name', coalesce(pr.full_name, 'Unassigned'), 'followups', o.n, 'oldest_days', o.oldest) order by o.n desc), '[]'::jsonb)
          from (select * from overdue order by n desc limit 8) o left join public.profiles pr on pr.id = o.user_id))
    )
  );
end $$;

-- ------------------------------------------------------------------ what needs the owner today
create or replace function public.get_owner_attention(target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer
set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  scope uuid[] := app_private.owner_scope(current_date, current_date, target_branch_id);
  org uuid := app_private.current_tenant_organization();
  focus uuid[] := case when target_branch_id is null then scope else array[target_branch_id] end;
begin
  return jsonb_build_object(
    'late_cars', (select jsonb_build_object('count', count(*), 'value', coalesce(sum(coalesce(total_value, booking_amount)), 0),
        'oldest_days', max(current_date - expected_delivery_date)) from public.bookings
      where organization_id = org and branch_id = any(focus) and deleted_at is null
        and status not in ('DELIVERED', 'CANCELLED') and expected_delivery_date < current_date),
    'no_car', (select jsonb_build_object('count', count(*), 'oldest_days', max(current_date - created_at::date)) from public.bookings
      where organization_id = org and branch_id = any(focus) and deleted_at is null
        and status in ('CONFIRMED', 'AWAITING_ALLOCATION') and created_at < now() - interval '15 days'),
    'old_stock', (select jsonb_build_object('count', count(*), 'oldest_days', max(current_date - received_at::date)) from public.stock_units
      where organization_id = org and branch_id = any(focus) and deleted_at is null and status = 'AVAILABLE'
        and received_at < now() - interval '90 days'),
    'complaints', (select jsonb_build_object('count', count(*), 'oldest_days', max(current_date - sla_due_at::date)) from public.customer_care_cases
      where organization_id = org and branch_id = any(focus) and deleted_at is null and closed_at is null and resolved_at is null
        and sla_due_at < now()),
    'approvals', (select jsonb_build_object('count', count(*), 'oldest_days', max(current_date - created_at::date)) from public.approvals
      where organization_id = org and branch_id = any(focus) and status = 'PENDING'),
    'followups', (select jsonb_build_object('count', count(*), 'oldest_days', max(current_date - due_at::date)) from public.followups
      where organization_id = org and branch_id = any(focus) and status = 'OPEN' and due_at < now()),
    'unanswered', (select jsonb_build_object('count', count(*), 'oldest_days', max(current_date - created_at::date)) from public.leads
      where organization_id = org and branch_id = any(focus) and deleted_at is null and source <> 'Manual'
        and first_contacted_at is null and lifecycle_status = 'New'
        and created_at between now() - interval '30 days' and now() - interval '24 hours'),
    'low_reviews', (select jsonb_build_object('count', count(*)) from public.feedback_requests
      where organization_id = org and branch_id = any(focus) and rating <= 2 and submitted_at >= now() - interval '7 days'),
    'credits', (select jsonb_build_object('balance', coalesce(sum(amount), 0),
        'used_30_days', coalesce(-sum(amount) filter (where transaction_type = 'CONSUMPTION' and created_at >= now() - interval '30 days'), 0))
      from public.credit_ledger where organization_id = org and ledger_kind = 'AI'),
    'incidents', (select coalesce(jsonb_agg(jsonb_build_object('title', title, 'detail', detail) order by opened_at desc), '[]'::jsonb)
      from public.admin_incidents where organization_id = org and closed_at is null and severity <> 'INFO')
  );
end $$;

revoke all on function public.get_owner_overview(date, date, uuid), public.get_owner_sales(date, date, uuid), public.get_owner_attention(uuid) from public, anon;
grant execute on function public.get_owner_overview(date, date, uuid), public.get_owner_sales(date, date, uuid), public.get_owner_attention(uuid) to authenticated, service_role;
revoke all on function app_private.owner_scope(date, date, uuid), app_private.owner_periods(date, date) from public;
