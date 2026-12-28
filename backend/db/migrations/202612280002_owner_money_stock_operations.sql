-- Business Owner: Money, Stock, Operations and Bookings & Delivery. Every figure here has its list in
-- get_owner_records, read from the same helper, so a bar and the list behind it cannot disagree.

create or replace function pg_temp.patch(fn regprocedure, mark text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text := pg_get_functiondef(fn);
begin
  if (length(body) - length(replace(body, mark, ''))) / length(mark) <> times then
    raise exception 'patch missed: % [%]', fn, left(mark, 60);
  end if;
  execute replace(body, mark, replacement);
end $$;

-- ------------------------------------------------------------------ shared rows
-- How long something has waited, in the four steps every owner chart uses.
create or replace function app_private.owner_age_band(days integer, steps integer[]) returns text
language sql immutable set search_path to '' as $$
  select case when days <= steps[1] then '0-' || steps[1]
    when days <= steps[2] then (steps[1] + 1) || '-' || steps[2]
    when days <= steps[3] then (steps[2] + 1) || '-' || steps[3]
    else 'over ' || steps[3] end
$$;

-- What customers still have to pay, one row per booking with a balance.
create or replace function app_private.owner_dues(org uuid, branches uuid[])
returns table (booking_id uuid, branch_id uuid, balance numeric, delivered boolean, since timestamptz, band text)
language sql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
  select b.id, b.branch_id, b.payable - b.paid, b.status = 'DELIVERED', b.since,
    app_private.owner_age_band(current_date - b.since::date, array[15, 30, 60])
  from (
    select k.id, k.branch_id, k.status,
      coalesce(k.total_value, k.booking_amount) + app_private.booking_accessory_addons(k.id) as payable,
      coalesce((select sum(p.amount) from public.booking_payments p
        where p.organization_id = org and p.booking_id = k.id and p.deleted_at is null), 0) as paid,
      -- A delivered car is counted from the day it left; a booked one from the booking.
      coalesce((select d.delivered_at from public.delivery_cases d where d.organization_id = org and d.booking_id = k.id
        and d.deleted_at is null and d.status = 'DELIVERED' limit 1), k.created_at) as since
    from public.bookings k
    where k.organization_id = org and k.branch_id = any(branches) and k.deleted_at is null and k.status <> 'CANCELLED'
  ) b where b.payable - b.paid > 0
$$;

-- A booking's cancellation is dated by its history; older ones only have the last change.
create or replace function app_private.owner_cancellations(org uuid, branches uuid[])
returns table (booking_id uuid, branch_id uuid, at timestamptz, value numeric, reason text)
language sql stable security definer set search_path to '' as $$
  select b.id, b.branch_id,
    coalesce((select max(h.created_at) from public.booking_status_history h
      where h.organization_id = org and h.booking_id = b.id and h.to_status = 'CANCELLED'), b.updated_at),
    coalesce(b.total_value, b.booking_amount, 0), coalesce(nullif(btrim(b.cancel_reason), ''), 'Not recorded')
  from public.bookings b
  where b.organization_id = org and b.branch_id = any(branches) and b.deleted_at is null and b.status = 'CANCELLED'
$$;

-- What banks and insurers owe the dealership.
create or replace function app_private.owner_payouts(org uuid, branches uuid[])
returns table (id uuid, kind text, branch_id uuid, customer_id uuid, booking_id uuid, party text, earned_at timestamptz, expected numeric, received numeric)
language sql stable security definer set search_path to '' as $$
  select f.id, 'FINANCE', f.branch_id, f.customer_id, f.booking_id, coalesce(nullif(btrim(f.lender), ''), 'Bank not noted'),
    coalesce(f.disbursed_at, f.updated_at), coalesce(p.payout_expected, 0), coalesce(p.payout_received, 0)
  from public.finance_case_payouts p join public.finance_cases f on f.id = p.finance_case_id
  where p.organization_id = org and f.organization_id = org and f.branch_id = any(branches) and f.deleted_at is null and f.status = 'DISBURSED'
  union all
  select i.id, 'INSURANCE', i.branch_id, i.customer_id, i.booking_id, coalesce(nullif(btrim(i.insurer), ''), 'Insurer not noted'),
    coalesce(i.issued_at, i.updated_at), coalesce(p.payout_expected, 0), coalesce(p.payout_received, 0)
  from public.insurance_case_payouts p join public.insurance_cases i on i.id = p.insurance_case_id
  where p.organization_id = org and i.organization_id = org and i.branch_id = any(branches) and i.deleted_at is null and i.status = 'POLICY_ISSUED'
$$;

-- Every department's work in one shape. stage_at is when an open case reached the step it is on.
create or replace function app_private.owner_cases(org uuid, branches uuid[])
returns table (department text, id uuid, branch_id uuid, customer_id uuid, booking_id uuid, owner_id uuid, stage text,
  opened_at timestamptz, stage_at timestamptz, due_at timestamptz, finished_at timestamptz, state text)
language sql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
  select 'FINANCE', c.id, c.branch_id, c.customer_id, c.booking_id, c.assigned_user_id, c.status, c.created_at,
    coalesce((select max(e.created_at) from public.finance_case_events e where e.finance_case_id = c.id and e.to_status = c.status
      and c.status not in ('DISBURSED', 'REJECTED', 'CANCELLED')), c.created_at), c.due_at,
    case when c.status = 'DISBURSED' then coalesce(c.disbursed_at, c.updated_at) end,
    case c.status when 'DISBURSED' then 'DONE' when 'REJECTED' then 'CLOSED' when 'CANCELLED' then 'CLOSED' else 'OPEN' end
  from public.finance_cases c where c.organization_id = org and c.branch_id = any(branches) and c.deleted_at is null
  union all
  select 'INSURANCE', c.id, c.branch_id, c.customer_id, c.booking_id, c.assigned_user_id, c.status, c.created_at,
    coalesce((select max(e.created_at) from public.insurance_case_events e where e.insurance_case_id = c.id and e.to_status = c.status
      and c.status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')), c.created_at), c.due_at,
    case when c.status in ('POLICY_ISSUED', 'OWN_POLICY') then coalesce(c.issued_at, c.updated_at) end,
    case c.status when 'POLICY_ISSUED' then 'DONE' when 'OWN_POLICY' then 'DONE' when 'CANCELLED' then 'CLOSED' else 'OPEN' end
  from public.insurance_cases c where c.organization_id = org and c.branch_id = any(branches) and c.deleted_at is null
  union all
  select 'RTO', c.id, c.branch_id, c.customer_id, c.booking_id, c.assigned_user_id, c.status, c.created_at,
    coalesce((select max(e.created_at) from public.rto_case_events e where e.rto_case_id = c.id and e.to_status = c.status
      and c.status not in ('COMPLETED', 'CANCELLED')), c.created_at), c.due_at,
    case when c.status = 'COMPLETED' then coalesce(c.completed_at, c.updated_at) end,
    case c.status when 'COMPLETED' then 'DONE' when 'CANCELLED' then 'CLOSED' else 'OPEN' end
  from public.rto_cases c where c.organization_id = org and c.branch_id = any(branches) and c.deleted_at is null
  union all
  select 'EXCHANGE', c.id, c.branch_id, c.customer_id, c.booking_id, c.assigned_user_id, c.status, c.created_at,
    coalesce((select max(e.created_at) from public.exchange_case_events e where e.exchange_case_id = c.id and e.to_status = c.status
      and c.status not in ('COMPLETED', 'REJECTED', 'CANCELLED')), c.created_at), c.due_at,
    case when c.status = 'COMPLETED' then coalesce(c.completed_at, c.updated_at) end,
    case c.status when 'COMPLETED' then 'DONE' when 'REJECTED' then 'CLOSED' when 'CANCELLED' then 'CLOSED' else 'OPEN' end
  from public.exchange_cases c where c.organization_id = org and c.branch_id = any(branches) and c.deleted_at is null
  union all
  select 'ACCESSORIES', c.id, c.branch_id, c.customer_id, c.booking_id, c.assigned_user_id, c.stage, c.created_at,
    coalesce(case c.stage when 'FITTING' then c.started_at when 'QC' then c.fitted_at end, c.created_at),
    (c.due_on + 1)::timestamptz, case when c.stage = 'DONE' then coalesce(c.completed_at, c.updated_at) end,
    case c.stage when 'DONE' then 'DONE' when 'CANCELLED' then 'CLOSED' else 'OPEN' end
  from public.accessory_fitment_jobs c where c.organization_id = org and c.branch_id = any(branches)
  union all
  select 'DELIVERY', c.id, c.branch_id, c.customer_id, c.booking_id, c.assigned_user_id, c.status, c.created_at,
    coalesce((select max(e.created_at) from public.delivery_case_events e where e.delivery_case_id = c.id and e.to_status = c.status
      and c.status not in ('DELIVERED', 'CANCELLED')), c.created_at), (c.promised_date + 1)::timestamptz,
    case when c.status = 'DELIVERED' then coalesce(c.delivered_at, c.updated_at) end,
    case c.status when 'DELIVERED' then 'DONE' when 'CANCELLED' then 'CLOSED' else 'OPEN' end
  from public.delivery_cases c where c.organization_id = org and c.branch_id = any(branches) and c.deleted_at is null
  union all
  select 'CUSTOMER_CARE', c.id, c.branch_id, c.customer_id, c.booking_id, c.assigned_user_id, c.status, c.created_at,
    coalesce((select max(e.created_at) from public.customer_care_events e where e.case_id = c.id and e.to_status = c.status
      and c.status not in ('RESOLVED', 'CLOSED')), c.created_at), c.sla_due_at,
    case when c.status in ('RESOLVED', 'CLOSED') then coalesce(c.resolved_at, c.closed_at, c.updated_at) end,
    case when c.status in ('RESOLVED', 'CLOSED') then 'DONE' else 'OPEN' end
  from public.customer_care_cases c where c.organization_id = org and c.branch_id = any(branches) and c.deleted_at is null
$$;

-- Every car not yet handed over, with the first thing that holds it: the Delivery desk's own check.
create or replace function app_private.owner_pending_cars(org uuid, branches uuid[])
returns table (booking_id uuid, delivery_id uuid, branch_id uuid, booked_at timestamptz, promised date, reason text, band text)
language sql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
  select b.id, d.id, b.branch_id, b.created_at, coalesce(d.promised_date, b.expected_delivery_date),
    case when d.id is null then 'CAR'
      else coalesce(app_private.delivery_readiness(d)->'blocked_by'->>0, case when d.scheduled_at is null then 'SLOT' else 'HANDOVER' end) end,
    app_private.owner_age_band(current_date - b.created_at::date, array[15, 30, 60])
  from public.bookings b
  left join lateral (select * from public.delivery_cases c where c.organization_id = org and c.booking_id = b.id and c.deleted_at is null
    and c.status not in ('DELIVERED', 'CANCELLED') order by c.created_at desc limit 1) d on true
  where b.organization_id = org and b.branch_id = any(branches) and b.deleted_at is null and b.status not in ('DELIVERED', 'CANCELLED')
$$;

-- Cars the dealership owns and has not sold.
create or replace function app_private.owner_stock_rows(org uuid, branches uuid[])
returns table (id uuid, branch_id uuid, model text, variant text, color text, vin text, received_at timestamptz, days integer, band text, price numeric)
language sql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
  select s.id, s.branch_id, coalesce(m.name, 'Not specified'), v.name, s.color, s.vin, s.received_at,
    greatest(current_date - coalesce(s.received_at, s.created_at)::date, 0),
    app_private.owner_age_band(greatest(current_date - coalesce(s.received_at, s.created_at)::date, 0), array[30, 60, 90]), v.ex_showroom_price
  from public.stock_units s
  left join public.vehicle_variants v on v.id = s.variant_id and v.organization_id = org
  left join public.vehicle_models m on m.id = v.model_id and m.organization_id = org
  where s.organization_id = org and s.branch_id = any(branches) and s.deleted_at is null and s.status = 'AVAILABLE'
$$;

-- ------------------------------------------------------------------ money
create or replace function public.get_owner_money(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer
set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  scope uuid[] := app_private.owner_scope(target_from, target_to, target_branch_id);
  org uuid := app_private.current_tenant_organization();
  focus uuid[] := case when target_branch_id is null then scope else array[target_branch_id] end;
  range_start timestamptz := target_from::timestamptz;
  range_end timestamptz := (target_to + 1)::timestamptz;
  trend_start date := (date_trunc('month', current_date) - interval '5 months')::date;
begin
  return (
    with dues as materialized (select * from app_private.owner_dues(org, focus)),
    cancelled as materialized (select * from app_private.owner_cancellations(org, focus)),
    payouts as materialized (select * from app_private.owner_payouts(org, focus)),
    loans as materialized (
      select f.id, coalesce(f.do_amount, f.approved_amount, f.loan_amount, 0) as amount,
        app_private.owner_age_band(current_date - coalesce(f.do_date, f.updated_at::date), array[3, 7, 15]) as band
      from public.finance_cases f where f.organization_id = org and f.branch_id = any(focus) and f.deleted_at is null and f.status in ('APPROVED', 'DO_RECEIVED')
    ), months as (select m::date as month from generate_series(trend_start, date_trunc('month', current_date), interval '1 month') m)
    select jsonb_build_object(
      'modes', (select coalesce(jsonb_agg(jsonb_build_object('name', mode, 'amount', amount, 'count', n) order by amount desc), '[]'::jsonb) from (
        select p.payment_mode as mode, sum(p.amount) as amount, count(*) as n from public.booking_payments p
        where p.organization_id = org and p.branch_id = any(focus) and p.deleted_at is null and p.received_at >= range_start and p.received_at < range_end group by 1) x),
      'due', jsonb_build_object(
        'open', (select coalesce(sum(balance), 0) from dues where not delivered), 'open_cars', (select count(*) from dues where not delivered),
        'delivered', (select coalesce(sum(balance), 0) from dues where delivered), 'delivered_cars', (select count(*) from dues where delivered),
        'bands', (select jsonb_agg(jsonb_build_object('band', b.band, 'open', coalesce(d.open, 0), 'delivered', coalesce(d.delivered, 0)) order by b.n)
          from unnest(array['0-15', '16-30', '31-60', 'over 60']) with ordinality b(band, n)
          left join (select band, sum(balance) filter (where not delivered) as open, sum(balance) filter (where delivered) as delivered from dues group by 1) d on d.band = b.band),
        'branches', (select coalesce(jsonb_agg(jsonb_build_object('branch_id', d.branch_id, 'name', b.name, 'open', d.open, 'delivered', d.delivered) order by d.open + d.delivered desc), '[]'::jsonb)
          from (select branch_id, coalesce(sum(balance) filter (where not delivered), 0) as open, coalesce(sum(balance) filter (where delivered), 0) as delivered from dues group by 1) d
          join public.branches b on b.id = d.branch_id)),
      'loans', jsonb_build_object('amount', (select coalesce(sum(amount), 0) from loans), 'count', (select count(*) from loans),
        'bands', (select jsonb_agg(jsonb_build_object('band', b.band, 'amount', coalesce(l.amount, 0), 'count', coalesce(l.n, 0)) order by b.n)
          from unnest(array['0-3', '4-7', '8-15', 'over 15']) with ordinality b(band, n)
          left join (select band, sum(amount) as amount, count(*) as n from loans group by 1) l on l.band = b.band)),
      'cancelled', jsonb_build_object(
        'count', (select count(*) from cancelled where at >= range_start and at < range_end),
        'value', (select coalesce(sum(value), 0) from cancelled where at >= range_start and at < range_end),
        'reasons', (select coalesce(jsonb_agg(jsonb_build_object('name', reason, 'count', n, 'value', value) order by n desc, value desc), '[]'::jsonb) from (
          select reason, count(*) as n, sum(value) as value from cancelled where at >= range_start and at < range_end group by 1 order by 2 desc limit 8) r),
        'months', (select jsonb_agg(jsonb_build_object('month', m.month, 'count', coalesce(c.n, 0), 'value', coalesce(c.value, 0)) order by m.month)
          from months m left join (select date_trunc('month', at)::date as month, count(*) as n, sum(value) as value from cancelled group by 1) c on c.month = m.month)),
      'payouts', jsonb_build_object(
        'expected', (select coalesce(sum(expected), 0) from payouts where earned_at >= range_start and earned_at < range_end),
        'received', (select coalesce(sum(received), 0) from payouts where earned_at >= range_start and earned_at < range_end),
        'pending', (select coalesce(sum(expected - received), 0) from payouts where expected > received),
        'months', (select jsonb_agg(jsonb_build_object('month', m.month,
            'finance_expected', coalesce(p.fe, 0), 'finance_received', coalesce(p.fr, 0), 'insurance_expected', coalesce(p.ie, 0), 'insurance_received', coalesce(p.ir, 0)) order by m.month)
          from months m left join (select date_trunc('month', earned_at)::date as month,
            sum(expected) filter (where kind = 'FINANCE') as fe, sum(received) filter (where kind = 'FINANCE') as fr,
            sum(expected) filter (where kind = 'INSURANCE') as ie, sum(received) filter (where kind = 'INSURANCE') as ir from payouts group by 1) p on p.month = m.month),
        'parties', (select coalesce(jsonb_agg(to_jsonb(x) order by x.pending desc), '[]'::jsonb) from (
          select kind, party as name, sum(expected - received) as pending, count(*) as cases from payouts where expected > received group by 1, 2 order by 3 desc limit 8) x))
    )
  );
end $$;

-- ------------------------------------------------------------------ stock
create or replace function public.get_owner_stock(target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer
set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  scope uuid[] := app_private.owner_scope(current_date, current_date, target_branch_id);
  org uuid := app_private.current_tenant_organization();
  focus uuid[] := case when target_branch_id is null then scope else array[target_branch_id] end;
begin
  return (
    with cars as materialized (select * from app_private.owner_stock_rows(org, focus)),
    -- What sold in the last 90 days says how fast the yard empties.
    sold as materialized (
      select coalesce(m.name, 'Not specified') as model, count(*) as n
      from public.bookings b left join public.vehicle_variants v on v.id = b.variant_id and v.organization_id = org
      left join public.vehicle_models m on m.id = v.model_id and m.organization_id = org
      where b.organization_id = org and b.branch_id = any(focus) and b.deleted_at is null and b.status <> 'CANCELLED' and b.created_at >= now() - interval '90 days'
      group by 1
    ), wanted as materialized (
      select coalesce(m.name, 'Not specified') as model, count(*) as n
      from public.bookings b left join public.vehicle_variants v on v.id = b.variant_id and v.organization_id = org
      left join public.vehicle_models m on m.id = v.model_id and m.organization_id = org
      where b.organization_id = org and b.branch_id = any(focus) and b.deleted_at is null and b.status in ('CONFIRMED', 'AWAITING_ALLOCATION')
      group by 1
    ), models as (
      select coalesce(c.model, s.model, w.model) as name, coalesce(c.n, 0) as cars, coalesce(c.days, 0) as average_days,
        coalesce(c.old, 0) as old, coalesce(s.n, 0) as sold, coalesce(w.n, 0) as waiting
      from (select model, count(*) as n, round(avg(days)) as days, count(*) filter (where days > 60) as old from cars group by 1) c
      full join sold s on s.model = c.model full join wanted w on w.model = coalesce(c.model, s.model)
    )
    select jsonb_build_object(
      'cars', (select count(*) from cars), 'value', (select coalesce(sum(price), 0) from cars),
      'average_days', (select round(avg(days)) from cars),
      'over_60', (select count(*) from cars where days > 60), 'over_60_value', (select coalesce(sum(price), 0) from cars where days > 60),
      'over_90', (select count(*) from cars where days > 90), 'over_90_value', (select coalesce(sum(price), 0) from cars where days > 90),
      'sold_90', (select coalesce(sum(n), 0) from sold), 'waiting', (select coalesce(sum(n), 0) from wanted),
      'status', (select coalesce(jsonb_agg(jsonb_build_object('name', status, 'cars', n) order by n desc), '[]'::jsonb) from (
        select status, count(*) as n from public.stock_units where organization_id = org and branch_id = any(focus) and deleted_at is null
          and status not in ('DELIVERED', 'CANCELLED') group by 1) s),
      'branches', (select coalesce(jsonb_agg(jsonb_build_object('branch_id', x.branch_id, 'name', b.name, 'bands', x.bands, 'cars', x.n) order by x.n desc), '[]'::jsonb) from (
        select branch_id, sum(n) as n, jsonb_object_agg(band, n) as bands from (select branch_id, band, count(*) as n from cars group by 1, 2) y group by 1) x
        join public.branches b on b.id = x.branch_id),
      'models', (select coalesce(jsonb_agg(to_jsonb(m) order by m.cars desc, m.sold desc), '[]'::jsonb) from (select * from models order by cars desc, sold desc limit 15) m)
    )
  );
end $$;

-- ------------------------------------------------------------------ departments
create or replace function public.get_owner_operations(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer
set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  scope uuid[] := app_private.owner_scope(target_from, target_to, target_branch_id);
  org uuid := app_private.current_tenant_organization();
  focus uuid[] := case when target_branch_id is null then scope else array[target_branch_id] end;
begin
  return (
    with periods as materialized (select * from app_private.owner_periods(target_from, target_to)),
    cases as materialized (
      select c.*, extract(epoch from now() - c.stage_at) / 86400 as waited,
        extract(epoch from c.finished_at - c.opened_at) / 86400 as took,
        c.state = 'OPEN' and c.due_at < now() as late
      from app_private.owner_cases(org, focus) c
    ), now_p as (select * from periods where kind = 'current'), prev_p as (select * from periods where kind = 'previous'),
    stages as (select department, stage, count(*) as n, round(avg(waited)::numeric, 1) as days, count(*) filter (where late) as late from cases where state = 'OPEN' group by 1, 2)
    select jsonb_build_object(
      'departments', (select jsonb_agg(jsonb_build_object('key', d.key,
        'open', (select count(*) from cases where department = d.key and state = 'OPEN'),
        'late', (select count(*) from cases where department = d.key and late),
        'not_taken', (select count(*) from cases where department = d.key and state = 'OPEN' and owner_id is null),
        'opened', (select count(*) from cases, now_p p where department = d.key and opened_at >= p.range_start and opened_at < p.range_end),
        'finished', (select count(*) from cases, now_p p where department = d.key and state = 'DONE' and finished_at >= p.range_start and finished_at < p.range_end),
        'finished_before', (select count(*) from cases, prev_p p where department = d.key and state = 'DONE' and finished_at >= p.range_start and finished_at < p.range_end),
        'days', (select round(percentile_cont(0.5) within group (order by took)::numeric, 1) from cases, now_p p where department = d.key and state = 'DONE' and took >= 0 and finished_at >= p.range_start and finished_at < p.range_end),
        'days_before', (select round(percentile_cont(0.5) within group (order by took)::numeric, 1) from cases, prev_p p where department = d.key and state = 'DONE' and took >= 0 and finished_at >= p.range_start and finished_at < p.range_end),
        'stages', (select coalesce(jsonb_agg(jsonb_build_object('stage', stage, 'count', n, 'days', days, 'late', late) order by n desc), '[]'::jsonb) from stages where department = d.key)
      ) order by d.n) from unnest(array['FINANCE', 'INSURANCE', 'RTO', 'EXCHANGE', 'ACCESSORIES', 'DELIVERY', 'CUSTOMER_CARE']) with ordinality d(key, n)),
      'branches', (select coalesce(jsonb_agg(jsonb_build_object('branch_id', x.branch_id, 'name', b.name, 'open', x.n, 'late', x.late) order by x.n desc), '[]'::jsonb)
        from (select branch_id, count(*) as n, count(*) filter (where late) as late from cases where state = 'OPEN' group by 1) x join public.branches b on b.id = x.branch_id)
    )
  );
end $$;

-- ------------------------------------------------------------------ deliveries
create or replace function public.get_owner_deliveries(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer
set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  scope uuid[] := app_private.owner_scope(target_from, target_to, target_branch_id);
  org uuid := app_private.current_tenant_organization();
  focus uuid[] := case when target_branch_id is null then scope else array[target_branch_id] end;
  trend_start date := (date_trunc('month', current_date) - interval '11 months')::date;
begin
  return (
    with periods as materialized (select * from app_private.owner_periods(target_from, target_to)),
    pending as materialized (select * from app_private.owner_pending_cars(org, focus)),
    done as materialized (
      select d.id, d.branch_id, d.delivered_at, extract(epoch from d.delivered_at - b.created_at) / 86400 as took,
        coalesce(d.promised_date, b.expected_delivery_date) as promised
      from public.delivery_cases d join public.bookings b on b.id = d.booking_id and b.organization_id = org
      where d.organization_id = org and d.branch_id = any(focus) and d.deleted_at is null and d.status = 'DELIVERED'
        and d.delivered_at >= least(trend_start, target_from - 400)
    ), spans as (
      select p.kind, count(d.id) as cars, round(avg(d.took)::numeric, 1) as days,
        count(d.id) filter (where d.promised is not null) as promised, count(d.id) filter (where d.delivered_at::date <= d.promised) as on_time
      from periods p left join done d on d.delivered_at >= p.range_start and d.delivered_at < p.range_end group by 1
    )
    select jsonb_build_object(
      'periods', (select jsonb_object_agg(kind, jsonb_build_object('cars', cars, 'days', days, 'promised', promised, 'on_time', on_time)) from spans),
      'waiting', (select count(*) from pending), 'late', (select count(*) from pending where promised < current_date),
      'no_date', (select count(*) from pending where promised is null),
      'reasons', (select coalesce(jsonb_agg(jsonb_build_object('key', reason, 'cars', n, 'late', late) order by n desc), '[]'::jsonb) from (
        select reason, count(*) as n, count(*) filter (where promised < current_date) as late from pending group by 1) r),
      'bands', (select jsonb_agg(jsonb_build_object('band', b.band, 'cars', coalesce(p.n, 0)) order by b.n)
        from unnest(array['0-15', '16-30', '31-60', 'over 60']) with ordinality b(band, n) left join (select band, count(*) as n from pending group by 1) p on p.band = b.band),
      'next', (select jsonb_agg(jsonb_build_object('day', d.day::date, 'cars', (select count(*) from pending where promised = d.day::date),
          'ready', (select count(*) from pending where promised = d.day::date and reason in ('SLOT', 'HANDOVER'))) order by d.day)
        from generate_series(current_date, current_date + 13, interval '1 day') d(day)),
      'months', (select jsonb_agg(jsonb_build_object('month', m.month::date, 'cars', coalesce(x.n, 0), 'days', x.days) order by m.month)
        from generate_series(trend_start, date_trunc('month', current_date), interval '1 month') m(month)
        left join (select date_trunc('month', delivered_at)::date as month, count(*) as n, round(avg(took)::numeric, 1) as days from done group by 1) x on x.month = m.month::date),
      'branches', (select coalesce(jsonb_agg(jsonb_build_object('branch_id', b.id, 'name', b.name,
          'waiting', (select count(*) from pending where branch_id = b.id), 'late', (select count(*) from pending where branch_id = b.id and promised < current_date),
          'days', (select round(avg(took)::numeric, 1) from done, periods p where p.kind = 'current' and branch_id = b.id and delivered_at >= p.range_start and delivered_at < p.range_end)) order by b.name), '[]'::jsonb)
        from public.branches b where b.organization_id = org and b.id = any(focus) and b.deleted_at is null)
    )
  );
end $$;

revoke all on function public.get_owner_money(date, date, uuid), public.get_owner_stock(uuid), public.get_owner_operations(date, date, uuid), public.get_owner_deliveries(date, date, uuid) from public, anon;
grant execute on function public.get_owner_money(date, date, uuid), public.get_owner_stock(uuid), public.get_owner_operations(date, date, uuid), public.get_owner_deliveries(date, date, uuid) to authenticated, service_role;

-- ------------------------------------------------------------------ the lists behind them
-- $1 organization, $2 showrooms, $3 from, $4 to, $5 value. Fixed text only.
create or replace function app_private.owner_record_source(target_kind text) returns text
language sql immutable set search_path to '' set timezone to 'Asia/Kolkata' as $$
  select case target_kind
    when 'mode' then $q$select p.id, b.customer_id, c.full_name, concat_ws(' · ', b.booking_number, p.reference), p.branch_id, b.assigned_user_id, p.received_at, p.amount, b.status::text
      from public.booking_payments p join public.bookings b on b.id = p.booking_id and b.organization_id = $1
      left join public.customers c on c.id = b.customer_id and c.organization_id = $1
      where p.organization_id = $1 and p.branch_id = any($2) and p.deleted_at is null and p.received_at >= $3 and p.received_at < $4 and p.payment_mode = $5$q$
    when 'due' then $q$select b.id, b.customer_id, c.full_name, b.booking_number, d.branch_id, b.assigned_user_id, d.since, d.balance, b.status::text
      from app_private.owner_dues($1, $2) d join public.bookings b on b.id = d.booking_id
      left join public.customers c on c.id = b.customer_id and c.organization_id = $1
      where ($5::text is null or d.band = $5 or (case when d.delivered then 'DELIVERED' else 'OPEN' end) = $5)$q$
    when 'loans' then $q$select f.id, f.customer_id, c.full_name, f.lender, f.branch_id, f.assigned_user_id, coalesce(f.do_date::timestamptz, f.updated_at), coalesce(f.do_amount, f.approved_amount, f.loan_amount), f.status::text
      from public.finance_cases f left join public.customers c on c.id = f.customer_id and c.organization_id = $1
      where f.organization_id = $1 and f.branch_id = any($2) and f.deleted_at is null and f.status in ('APPROVED', 'DO_RECEIVED')
        and ($5::text is null or app_private.owner_age_band(current_date - coalesce(f.do_date, f.updated_at::date), array[3, 7, 15]) = $5)$q$
    when 'cancelled_on' then $q$select b.id, b.customer_id, c.full_name, concat_ws(' · ', b.booking_number, x.reason), x.branch_id, b.assigned_user_id, x.at, x.value, b.status::text
      from app_private.owner_cancellations($1, $2) x join public.bookings b on b.id = x.booking_id
      left join public.customers c on c.id = b.customer_id and c.organization_id = $1
      where x.at >= $3 and x.at < $4 and ($5::text is null or x.reason = $5)$q$
    when 'payouts' then $q$select p.id, p.customer_id, c.full_name, concat_ws(' · ', p.party, initcap(p.kind)), p.branch_id, null::uuid, p.earned_at, p.expected - p.received, case when p.received > 0 then 'Part received' else 'Not received' end
      from app_private.owner_payouts($1, $2) p left join public.customers c on c.id = p.customer_id and c.organization_id = $1
      where p.expected > p.received and ($5::text is null or p.party = $5)$q$
    when 'stock' then $q$select s.id, null::uuid, concat_ws(' ', s.model, s.variant), concat_ws(' · ', s.color, s.vin), s.branch_id, null::uuid, s.received_at, s.price, 'AVAILABLE'
      from app_private.owner_stock_rows($1, $2) s where ($5::text is null or s.band = $5 or s.model = $5 or ($5 = 'over 60' and s.days > 60))$q$
    when 'operations' then $q$select k.id, k.customer_id, c.full_name, b.booking_number, k.branch_id, k.owner_id, k.stage_at, null::numeric, k.stage
      from app_private.owner_cases($1, $2) k left join public.customers c on c.id = k.customer_id and c.organization_id = $1
      left join public.bookings b on b.id = k.booking_id and b.organization_id = $1
      where k.state = 'OPEN' and ($5::text is null or $5 in (k.department, k.department || ':' || k.stage) or ($5 = k.department || ':late' and k.due_at < now()) or ($5 = 'late' and k.due_at < now()) or ($5 = 'free' and k.owner_id is null))$q$
    when 'pending_cars' then $q$select b.id, b.customer_id, c.full_name, concat_ws(' · ', b.booking_number, case when p.promised is not null then 'promised ' || to_char(p.promised, 'DD Mon') end), p.branch_id, b.assigned_user_id, p.booked_at, coalesce(b.total_value, b.booking_amount), b.status::text
      from app_private.owner_pending_cars($1, $2) p join public.bookings b on b.id = p.booking_id
      left join public.customers c on c.id = b.customer_id and c.organization_id = $1
      where ($5::text is null or $5 in (p.reason, p.band, p.promised::text) or ($5 = 'late' and p.promised < current_date))$q$
  end
$$;
create or replace function app_private.owner_waits(target_kind text) returns boolean
language sql immutable set search_path to '' as $$
  select target_kind in ('late_cars', 'no_car', 'old_stock', 'complaints', 'followups', 'approvals', 'unanswered',
    'due', 'loans', 'payouts', 'stock', 'operations', 'pending_cars')
$$;
select pg_temp.patch('public.get_owner_records(text,date,date,uuid,text,integer)', '  if source_sql is null then',
  E'  source_sql := coalesce(source_sql, app_private.owner_record_source(target_kind));\n  if source_sql is null then');
select pg_temp.patch('public.get_owner_records(text,date,date,uuid,text,integer)',
  $m$target_kind in ('late_cars', 'no_car', 'old_stock', 'complaints', 'followups', 'approvals', 'unanswered')$m$, 'app_private.owner_waits(target_kind)', 2);

revoke all on function app_private.owner_age_band(integer, integer[]), app_private.owner_dues(uuid, uuid[]), app_private.owner_cancellations(uuid, uuid[]),
  app_private.owner_payouts(uuid, uuid[]), app_private.owner_cases(uuid, uuid[]), app_private.owner_pending_cars(uuid, uuid[]),
  app_private.owner_stock_rows(uuid, uuid[]), app_private.owner_record_source(text), app_private.owner_waits(text) from public;
