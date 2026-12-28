-- Business Owner: Add-on sales, Customers, People and Marketing.

-- ------------------------------------------------------------------ shared rows
-- Cars handed over in a period and what else each customer took from the dealership.
create or replace function app_private.owner_delivered_cars(org uuid, branches uuid[], range_start timestamptz, range_end timestamptz)
returns table (booking_id uuid, branch_id uuid, user_id uuid, delivered_at timestamptz, finance boolean, insurance boolean, accessories boolean, exchange boolean, accessory_value numeric)
language sql stable security definer set search_path to '' as $$
  select b.id, d.branch_id, b.assigned_user_id, d.delivered_at,
    exists (select 1 from public.finance_cases f where f.organization_id = org and f.booking_id = b.id and f.deleted_at is null and f.status = 'DISBURSED'),
    exists (select 1 from public.insurance_cases i where i.organization_id = org and i.booking_id = b.id and i.deleted_at is null and i.status = 'POLICY_ISSUED'),
    coalesce(x.value, 0) > 0,
    exists (select 1 from public.exchange_cases e where e.organization_id = org and e.booking_id = b.id and e.deleted_at is null and e.status in ('PICKED_UP', 'COMPLETED')),
    coalesce(x.value, 0)
  from public.delivery_cases d join public.bookings b on b.id = d.booking_id and b.organization_id = org and b.deleted_at is null
  left join lateral (select sum(a.unit_price * a.quantity) as value from public.booking_accessories a where a.organization_id = org and a.booking_id = b.id and a.status <> 'CANCELLED') x on true
  where d.organization_id = org and d.branch_id = any(branches) and d.deleted_at is null and d.status = 'DELIVERED' and d.delivered_at >= range_start and d.delivered_at < range_end
$$;

-- ------------------------------------------------------------------ add-on sales
create or replace function public.get_owner_addons(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer
set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  scope uuid[] := app_private.owner_scope(target_from, target_to, target_branch_id);
  org uuid := app_private.current_tenant_organization();
  focus uuid[] := case when target_branch_id is null then scope else array[target_branch_id] end;
  trend_start date := (date_trunc('month', current_date) - interval '5 months')::date;
begin
  return (
    with periods as materialized (select * from app_private.owner_periods(target_from, target_to)),
    cars as materialized (
      select * from app_private.owner_delivered_cars(org, focus, least(trend_start::timestamptz, (select min(range_start) from periods where kind <> 'last_year')), greatest((current_date + 1)::timestamptz, (target_to + 1)::timestamptz))
    ), now_cars as materialized (select c.* from cars c join periods p on p.kind = 'current' and c.delivered_at >= p.range_start and c.delivered_at < p.range_end)
    select jsonb_build_object(
      'periods', (select jsonb_object_agg(kind, to_jsonb(x) - 'kind') from (
        select p.kind, count(c.booking_id) as cars, count(*) filter (where c.finance) as finance, count(*) filter (where c.insurance) as insurance,
          count(*) filter (where c.accessories) as accessories, count(*) filter (where c.exchange) as exchange, coalesce(sum(c.accessory_value), 0) as accessory_value,
          count(*) filter (where c.booking_id is not null and not (c.finance or c.insurance or c.accessories or c.exchange)) as nothing
        from periods p left join cars c on c.delivered_at >= p.range_start and c.delivered_at < p.range_end where p.kind <> 'last_year' group by 1) x),
      'counter', (select jsonb_build_object('sales', count(*), 'value', coalesce(sum(s.total), 0)) from public.accessory_counter_sales s, periods p
        where p.kind = 'current' and s.organization_id = org and s.branch_id = any(focus) and s.cancelled_at is null and s.sold_at >= p.range_start and s.sold_at < p.range_end),
      'months', (select jsonb_agg(jsonb_build_object('month', m::date, 'cars', coalesce(x.cars, 0), 'finance', coalesce(x.finance, 0), 'insurance', coalesce(x.insurance, 0),
          'accessories', coalesce(x.accessories, 0), 'exchange', coalesce(x.exchange, 0)) order by m)
        from generate_series(trend_start, date_trunc('month', current_date), interval '1 month') m
        left join (select date_trunc('month', delivered_at)::date as month, count(*) as cars, count(*) filter (where finance) as finance, count(*) filter (where insurance) as insurance,
          count(*) filter (where accessories) as accessories, count(*) filter (where exchange) as exchange from cars group by 1) x on x.month = m::date),
      'branches', (select coalesce(jsonb_agg(jsonb_build_object('name', b.name, 'cars', x.cars, 'finance', x.finance, 'insurance', x.insurance, 'accessories', x.accessories, 'exchange', x.exchange) order by x.cars desc), '[]'::jsonb) from (
        select branch_id, count(*) as cars, count(*) filter (where finance) as finance, count(*) filter (where insurance) as insurance, count(*) filter (where accessories) as accessories, count(*) filter (where exchange) as exchange
        from now_cars group by 1) x join public.branches b on b.id = x.branch_id),
      'people', (select coalesce(jsonb_agg(jsonb_build_object('user_id', x.user_id, 'name', coalesce(p.full_name, 'Unassigned'), 'cars', x.cars, 'addons', x.addons) order by x.addons::numeric / x.cars desc, x.cars desc), '[]'::jsonb) from (
        select user_id, count(*) as cars, sum(finance::int + insurance::int + accessories::int + exchange::int) as addons from now_cars group by 1 order by 3 desc limit 15) x
        left join public.profiles p on p.id = x.user_id)
    )
  );
end $$;

-- ------------------------------------------------------------------ how customers feel
create or replace function public.get_owner_customers(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer
set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  scope uuid[] := app_private.owner_scope(target_from, target_to, target_branch_id);
  org uuid := app_private.current_tenant_organization();
  focus uuid[] := case when target_branch_id is null then scope else array[target_branch_id] end;
  trend_start date := (date_trunc('month', current_date) - interval '5 months')::date;
  since timestamptz := least(trend_start, target_from - 401)::timestamptz;
begin
  return (
    with periods as materialized (select * from app_private.owner_periods(target_from, target_to)),
    scores as materialized (select c.id, c.branch_id, c.score, c.done_at as at from public.care_calls c
      where c.organization_id = org and c.branch_id = any(focus) and c.score is not null and c.done_at >= since),
    reviews as materialized (select r.id, r.branch_id, r.rating, r.submitted_at as at, r.review_redirected_at is not null as google from public.feedback_requests r
      where r.organization_id = org and r.branch_id = any(focus) and r.rating is not null and r.submitted_at >= since),
    complaints as materialized (select k.id, k.branch_id, coalesce(nullif(btrim(k.category), ''), 'Not noted') as category, nullif(k.root_cause, '') as cause, k.created_at,
        coalesce(k.resolved_at, k.closed_at) as done_at, k.sla_due_at from public.customer_care_cases k
      where k.organization_id = org and k.branch_id = any(focus) and k.deleted_at is null and k.case_type = 'COMPLAINT'),
    renewals as materialized (select r.id, r.status, r.due_date from public.insurance_renewals r join public.insurance_cases i on i.id = r.insurance_case_id and i.organization_id = org
      where r.organization_id = org and i.branch_id = any(focus)),
    months as (select m::date as month from generate_series(trend_start, date_trunc('month', current_date), interval '1 month') m)
    select jsonb_build_object(
      'periods', (select jsonb_object_agg(p.kind, jsonb_build_object(
          'answered', (select count(*) from scores s where s.at >= p.range_start and s.at < p.range_end), 'score', (select round(avg(score), 1) from scores s where s.at >= p.range_start and s.at < p.range_end),
          'happy', (select count(*) from scores s where s.at >= p.range_start and s.at < p.range_end and score >= 9), 'unhappy', (select count(*) from scores s where s.at >= p.range_start and s.at < p.range_end and score <= 6),
          'reviews', (select count(*) from reviews r where r.at >= p.range_start and r.at < p.range_end), 'rating', (select round(avg(rating), 1) from reviews r where r.at >= p.range_start and r.at < p.range_end),
          'google', (select count(*) from reviews r where r.at >= p.range_start and r.at < p.range_end and google),
          'complaints', (select count(*) from complaints c where c.created_at >= p.range_start and c.created_at < p.range_end))) from periods p where p.kind <> 'last_year'),
      'stars', (select jsonb_agg(jsonb_build_object('stars', n, 'reviews', (select count(*) from reviews r, periods p where p.kind = 'current' and r.at >= p.range_start and r.at < p.range_end and rating = n)) order by n desc) from generate_series(1, 5) n),
      'branches', (select coalesce(jsonb_agg(jsonb_build_object('branch_id', b.id, 'name', b.name,
          'rating', (select round(avg(rating), 1) from reviews r, periods p where p.kind = 'current' and r.branch_id = b.id and r.at >= p.range_start and r.at < p.range_end),
          'reviews', (select count(*) from reviews r, periods p where p.kind = 'current' and r.branch_id = b.id and r.at >= p.range_start and r.at < p.range_end),
          'complaints', (select count(*) from complaints c where c.branch_id = b.id and done_at is null), 'late', (select count(*) from complaints c where c.branch_id = b.id and done_at is null and sla_due_at < now())) order by b.name), '[]'::jsonb)
        from public.branches b where b.organization_id = org and b.id = any(focus) and b.deleted_at is null),
      'months', (select jsonb_agg(jsonb_build_object('month', m.month,
          'score', (select round(avg(score), 1) from scores where date_trunc('month', at)::date = m.month), 'rating', (select round(avg(rating), 1) from reviews where date_trunc('month', at)::date = m.month),
          'opened', (select count(*) from complaints where date_trunc('month', created_at)::date = m.month), 'solved', (select count(*) from complaints where date_trunc('month', done_at)::date = m.month)) order by m.month) from months m),
      'complaints', jsonb_build_object('open', (select count(*) from complaints where done_at is null), 'late', (select count(*) from complaints where done_at is null and sla_due_at < now()),
        'days', (select round(avg(extract(epoch from done_at - created_at) / 86400)::numeric, 1) from complaints, periods p where p.kind = 'current' and done_at >= p.range_start and done_at < p.range_end),
        'categories', (select coalesce(jsonb_agg(jsonb_build_object('name', category, 'open', o, 'total', n) order by n desc), '[]'::jsonb) from (
          select c.category, count(*) as n, count(*) filter (where done_at is null) as o from complaints c, periods p where p.kind = 'current' and (done_at is null or (created_at >= p.range_start and created_at < p.range_end)) group by 1 order by 2 desc limit 8) x),
        'causes', (select coalesce(jsonb_agg(jsonb_build_object('name', cause, 'cases', n) order by n desc), '[]'::jsonb) from (select cause, count(*) as n from complaints where cause is not null and created_at >= since group by 1 order by 2 desc limit 8) x)),
      'renewals', (select coalesce(jsonb_agg(jsonb_build_object('status', status, 'cases', n) order by n desc), '[]'::jsonb) from (select status, count(*) as n from renewals where due_date <= current_date + 60 and due_date >= current_date - 90 group by 1) x),
      'renewals_late', (select count(*) from renewals where due_date < current_date and status not in ('RENEWED', 'LOST'))
    )
  );
end $$;

-- ------------------------------------------------------------------ people
create or replace function public.get_owner_people(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer
set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  scope uuid[] := app_private.owner_scope(target_from, target_to, target_branch_id);
  org uuid := app_private.current_tenant_organization();
  focus uuid[] := case when target_branch_id is null then scope else array[target_branch_id] end;
begin
  return (
    with p as materialized (select * from app_private.owner_periods(target_from, target_to) where kind = 'current'),
    b4 as materialized (select * from app_private.owner_periods(target_from, target_to) where kind = 'previous'),
    staff as materialized (
      select distinct on (a.user_id) a.user_id, pr.full_name as name, r.role_key,
        exists (select 1 from public.team_members tm join public.teams t on t.id = tm.team_id where tm.organization_id = org and tm.user_id = a.user_id and tm.active and t.branch_id = any(focus)) as here,
        exists (select 1 from public.staff_leave l where l.organization_id = org and l.user_id = a.user_id and l.cancelled_at is null and current_date between l.starts_on and l.ends_on) as away
      from public.user_role_assignments a join public.roles r on r.id = a.role_id join public.profiles pr on pr.id = a.user_id
      where a.organization_id = org and a.active and pr.active and pr.deleted_at is null and r.role_key in ('sales_consultant', 'telecaller_bdc') order by a.user_id, r.role_key
    ), call_rows as (select c.assigned_user_id as u, count(*) as n, count(*) filter (where c.outcome in ('CONNECTED', 'ANSWERED', 'CALLBACK_REQUIRED', 'QUALIFIED') or (c.outcome is null and c.duration_seconds > 0)) as ok
      from public.calls c, p where c.organization_id = org and c.branch_id = any(focus) and coalesce(c.started_at, c.created_at) >= p.range_start and coalesce(c.started_at, c.created_at) < p.range_end group by 1
    ), done_rows as (select f.assigned_user_id as u, count(*) as n, count(*) filter (where f.completed_at <= f.due_at + interval '1 day') as on_time
      from public.followups f, p where f.organization_id = org and f.branch_id = any(focus) and f.status = 'COMPLETED' and f.completed_at >= p.range_start and f.completed_at < p.range_end group by 1
    ), late_rows as (select f.assigned_user_id as u, count(*) as n from public.followups f where f.organization_id = org and f.branch_id = any(focus) and f.status = 'OPEN' and f.due_at < now() group by 1
    ), drive_rows as (select d.assigned_user_id as u, count(*) as n from public.test_drive_appointments d, p where d.organization_id = org and d.branch_id = any(focus) and d.status = 'COMPLETED' and d.scheduled_at >= p.range_start and d.scheduled_at < p.range_end group by 1
    ), book_rows as (select b.assigned_user_id as u, count(*) filter (where b.created_at >= p.range_start and b.created_at < p.range_end) as n,
        coalesce(sum(coalesce(b.total_value, b.booking_amount)) filter (where b.created_at >= p.range_start and b.created_at < p.range_end), 0) as value,
        count(*) filter (where b.created_at >= b4.range_start and b.created_at < b4.range_end) as before
      from public.bookings b, p, b4 where b.organization_id = org and b.branch_id = any(focus) and b.deleted_at is null and b.status <> 'CANCELLED' and b.created_at >= b4.range_start group by 1
    ), lead_rows as (select l.assigned_user_id as u, count(*) as n from public.leads l, p where l.organization_id = org and l.branch_id = any(focus) and l.deleted_at is null and l.created_at >= p.range_start and l.created_at < p.range_end group by 1
    ), rows as (
      select s.user_id, s.name, s.role_key as role, s.away, s.here, coalesce(l.n, 0) as leads, coalesce(c.n, 0) as calls, coalesce(c.ok, 0) as connected, coalesce(f.n, 0) as followups, coalesce(f.on_time, 0) as on_time,
        coalesce(o.n, 0) as overdue, coalesce(d.n, 0) as drives, coalesce(b.n, 0) as bookings, coalesce(b.value, 0) as value, coalesce(b.before, 0) as bookings_before
      from staff s left join lead_rows l on l.u = s.user_id left join call_rows c on c.u = s.user_id left join done_rows f on f.u = s.user_id
      left join late_rows o on o.u = s.user_id left join drive_rows d on d.u = s.user_id left join book_rows b on b.u = s.user_id
    )
    select jsonb_build_object(
      'people', (select coalesce(jsonb_agg(to_jsonb(r) - 'here' order by r.bookings desc, r.calls desc, r.name), '[]'::jsonb) from (
        select * from rows where here or leads + calls + followups + overdue + drives + bookings > 0 order by bookings desc, calls desc, name limit 100) r),
      'away', (select coalesce(jsonb_agg(jsonb_build_object('name', pr.full_name, 'until', l.ends_on) order by pr.full_name), '[]'::jsonb)
        from public.staff_leave l join public.profiles pr on pr.id = l.user_id where l.organization_id = org and l.cancelled_at is null and current_date between l.starts_on and l.ends_on
          and (target_branch_id is null or exists (select 1 from public.team_members tm join public.teams t on t.id = tm.team_id where tm.user_id = l.user_id and tm.active and t.branch_id = target_branch_id))),
      'orphans', (select count(*) from public.leads l join public.profiles pr on pr.id = l.assigned_user_id where l.organization_id = org and l.branch_id = any(focus) and l.deleted_at is null
        and l.lifecycle_status <> 'Lost' and (not pr.active or pr.deleted_at is not null))
    )
  );
end $$;

-- ------------------------------------------------------------------ marketing
create or replace function public.get_owner_marketing(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb language plpgsql stable security definer
set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  scope uuid[] := app_private.owner_scope(target_from, target_to, target_branch_id);
  org uuid := app_private.current_tenant_organization();
  focus uuid[] := case when target_branch_id is null then scope else array[target_branch_id] end;
begin
  return (
    with periods as materialized (select * from app_private.owner_periods(target_from, target_to)),
    -- A campaign for every showroom is not split: with one showroom chosen only its own campaigns count.
    ads as materialized (select c.id, c.name, c.platform, coalesce(nullif(c.canonical_source, ''), 'Other') as source from public.marketing_campaigns c
      where c.organization_id = org and c.deleted_at is null and (target_branch_id is null or c.branch_id = target_branch_id)),
    spend as materialized (select m.campaign_id, m.metric_date, m.spend_amount as amount, m.clicks from public.marketing_campaign_daily_metrics m join ads on ads.id = m.campaign_id where m.organization_id = org),
    cohort as materialized (
      select l.id, p.kind, coalesce(nullif(btrim(l.source), ''), 'Other') as source, nullif(btrim(l.campaign), '') as campaign, (l.created_at)::date as day,
        exists (select 1 from public.bookings b where b.organization_id = org and b.lead_id = l.id and b.deleted_at is null and b.status <> 'CANCELLED') as booked
      from public.leads l join periods p on p.kind <> 'last_year' and l.created_at >= p.range_start and l.created_at < p.range_end
      where l.organization_id = org and l.branch_id = any(focus) and l.deleted_at is null and l.source <> 'Manual'
    )
    select jsonb_build_object(
      'connected', exists (select 1 from public.connected_accounts where organization_id = org and provider_key in ('meta_ads', 'google_ads') and deleted_at is null),
      'periods', (select jsonb_object_agg(p.kind, jsonb_build_object('spend', (select sum(amount) from spend where metric_date between p.from_day and p.to_day),
        'clicks', (select sum(clicks) from spend where metric_date between p.from_day and p.to_day), 'leads', (select count(*) from cohort c where c.kind = p.kind),
        'bookings', (select count(*) from cohort c where c.kind = p.kind and booked),
        -- Cost is divided only by what the paid sources brought, not by every online lead.
        'paid_leads', (select count(*) from cohort c where c.kind = p.kind and c.source in (select ads.source from spend join ads on ads.id = spend.campaign_id where metric_date between p.from_day and p.to_day and amount > 0)),
        'paid_bookings', (select count(*) from cohort c where c.kind = p.kind and booked and c.source in (select ads.source from spend join ads on ads.id = spend.campaign_id where metric_date between p.from_day and p.to_day and amount > 0))))
        from periods p where p.kind <> 'last_year'),
      'daily', (select jsonb_agg(jsonb_build_object('day', d::date, 'spend', (select sum(amount) from spend where metric_date = d::date), 'leads', (select count(*) from cohort where kind = 'current' and day = d::date)) order by d)
        from generate_series(target_from, target_to, interval '1 day') d),
      -- Spend is only known for the sources whose ads report it; the rest stay empty, never 0.
      'sources', (select coalesce(jsonb_agg(jsonb_build_object('name', coalesce(c.source, s.source), 'leads', coalesce(c.leads, 0), 'bookings', coalesce(c.bookings, 0), 'spend', s.amount) order by coalesce(c.leads, 0) desc, s.amount desc nulls last), '[]'::jsonb) from (
          select source, count(*) as leads, count(*) filter (where booked) as bookings from cohort where kind = 'current' group by 1 order by 2 desc limit 10) c
        -- A source that costs money and brings nobody must show.
        full join (select ads.source, sum(amount) as amount from spend join ads on ads.id = spend.campaign_id where metric_date between target_from and target_to group by 1) s on s.source = c.source),
      'campaigns', (select coalesce(jsonb_agg(jsonb_build_object('name', campaign, 'leads', leads, 'bookings', bookings) order by bookings desc, leads desc), '[]'::jsonb) from (
        select campaign, count(*) as leads, count(*) filter (where booked) as bookings from cohort where kind = 'current' and campaign is not null group by 1 order by 3 desc, 2 desc limit 10) c),
      'spenders', (select coalesce(jsonb_agg(jsonb_build_object('name', name, 'platform', platform, 'spend', amount) order by amount desc), '[]'::jsonb) from (
        select ads.name, ads.platform, sum(amount) as amount from spend join ads on ads.id = spend.campaign_id where metric_date between target_from and target_to group by 1, 2 having sum(amount) > 0 order by 3 desc limit 10) x)
    )
  );
end $$;

revoke all on function public.get_owner_addons(date, date, uuid), public.get_owner_customers(date, date, uuid), public.get_owner_people(date, date, uuid), public.get_owner_marketing(date, date, uuid) from public, anon;
grant execute on function public.get_owner_addons(date, date, uuid), public.get_owner_customers(date, date, uuid), public.get_owner_people(date, date, uuid), public.get_owner_marketing(date, date, uuid) to authenticated, service_role;

-- ------------------------------------------------------------------ the lists behind them
create or replace function app_private.owner_record_source_more(target_kind text) returns text
language sql immutable set search_path to '' set timezone to 'Asia/Kolkata' as $$
  select case target_kind
    -- '<add-on>' took it, 'no:<add-on>' did not, 'none' took nothing.
    when 'addons' then $q$select b.id, b.customer_id, c.full_name, b.booking_number, x.branch_id, x.user_id, x.delivered_at, coalesce(b.total_value, b.booking_amount), 'DELIVERED'
      from app_private.owner_delivered_cars($1, $2, $3, $4) x join public.bookings b on b.id = x.booking_id left join public.customers c on c.id = b.customer_id and c.organization_id = $1
      where case $5 when 'finance' then x.finance when 'insurance' then x.insurance when 'accessories' then x.accessories when 'exchange' then x.exchange
        when 'no:finance' then not x.finance when 'no:insurance' then not x.insurance when 'no:accessories' then not x.accessories when 'no:exchange' then not x.exchange
        when 'none' then not (x.finance or x.insurance or x.accessories or x.exchange) else x.user_id::text = $5 or $5 is null end$q$
    when 'reviews' then $q$select r.id, r.customer_id, coalesce(c.full_name, l.customer_name), r.comments, r.branch_id, r.requested_by, r.submitted_at, null::numeric, r.rating::text || ' of 5'
      from public.feedback_requests r left join public.customers c on c.id = r.customer_id and c.organization_id = $1 left join public.leads l on l.id = r.lead_id and l.organization_id = $1
      where r.organization_id = $1 and r.branch_id = any($2) and r.rating is not null and r.submitted_at >= $3 and r.submitted_at < $4 and ($5::text is null or r.rating::text = $5)$q$
    when 'scores' then $q$select k.id, k.customer_id, c.full_name, k.remarks, k.branch_id, k.done_by, k.done_at, null::numeric, k.score::text || ' of 10'
      from public.care_calls k left join public.customers c on c.id = k.customer_id and c.organization_id = $1
      where k.organization_id = $1 and k.branch_id = any($2) and k.score is not null and k.done_at >= $3 and k.done_at < $4 and ($5::text is null or ($5 = 'happy' and k.score >= 9) or ($5 = 'unhappy' and k.score <= 6))$q$
    when 'open_complaints' then $q$select k.id, k.customer_id, c.full_name, concat_ws(' · ', k.subject, k.department), k.branch_id, k.assigned_user_id, k.created_at, null::numeric, k.status::text
      from public.customer_care_cases k left join public.customers c on c.id = k.customer_id and c.organization_id = $1
      where k.organization_id = $1 and k.branch_id = any($2) and k.deleted_at is null and k.case_type = 'COMPLAINT' and k.resolved_at is null and k.closed_at is null
        and ($5::text is null or ($5 = 'late' and k.sla_due_at < now()) or coalesce(nullif(btrim(k.category), ''), 'Not noted') = $5)$q$
    when 'renewals' then $q$select r.id, i.customer_id, c.full_name, concat_ws(' · ', i.insurer, i.policy_number), i.branch_id, i.assigned_user_id, r.due_date::timestamptz, coalesce(r.quoted_premium, i.total_premium), r.status::text
      from public.insurance_renewals r join public.insurance_cases i on i.id = r.insurance_case_id and i.organization_id = $1 left join public.customers c on c.id = i.customer_id and c.organization_id = $1
      where r.organization_id = $1 and i.branch_id = any($2) and case when $5 = 'late' then r.due_date < current_date and r.status not in ('RENEWED', 'LOST')
        else r.due_date between current_date - 90 and current_date + 60 and ($5::text is null or r.status::text = $5) end$q$
    when 'person_overdue' then $q$select f.id, coalesce(f.customer_id, l.customer_id), coalesce(c.full_name, l.customer_name), f.reason, f.branch_id, f.assigned_user_id, f.due_at, null::numeric, 'Overdue'
      from public.followups f left join public.leads l on l.id = f.lead_id and l.organization_id = $1 left join public.customers c on c.id = f.customer_id and c.organization_id = $1
      where f.organization_id = $1 and f.branch_id = any($2) and f.status = 'OPEN' and f.due_at < now() and f.assigned_user_id::text = $5$q$
    when 'orphans' then $q$select l.id, l.customer_id, l.customer_name, concat_ws(' · ', l.interested_model, l.source), l.branch_id, l.assigned_user_id, l.created_at, null::numeric, l.lifecycle_status::text
      from public.leads l join public.profiles p on p.id = l.assigned_user_id where l.organization_id = $1 and l.branch_id = any($2) and l.deleted_at is null and l.lifecycle_status <> 'Lost' and (not p.active or p.deleted_at is not null)$q$
    when 'campaign' then $q$select l.id, l.customer_id, l.customer_name, concat_ws(' · ', l.interested_model, l.source), l.branch_id, l.assigned_user_id, l.created_at, null::numeric, l.lifecycle_status::text
      from public.leads l where l.organization_id = $1 and l.branch_id = any($2) and l.deleted_at is null and l.source <> 'Manual' and l.created_at >= $3 and l.created_at < $4 and btrim(l.campaign) = $5$q$
  end
$$;
do $$
declare body text := pg_get_functiondef('public.get_owner_records(text,date,date,uuid,text,integer)'::regprocedure);
  mark text := 'coalesce(source_sql, app_private.owner_record_source(target_kind))';
begin
  if position(mark in body) = 0 then raise exception 'patch missed: get_owner_records'; end if;
  execute replace(body, mark, 'coalesce(source_sql, app_private.owner_record_source(target_kind), app_private.owner_record_source_more(target_kind))');
end $$;
create or replace function app_private.owner_waits(target_kind text) returns boolean
language sql immutable set search_path to '' as $$
  select target_kind in ('late_cars', 'no_car', 'old_stock', 'complaints', 'followups', 'approvals', 'unanswered',
    'due', 'loans', 'payouts', 'stock', 'operations', 'pending_cars', 'open_complaints', 'renewals', 'person_overdue', 'orphans')
$$;
revoke all on function app_private.owner_delivered_cars(uuid, uuid[], timestamptz, timestamptz), app_private.owner_record_source_more(text), app_private.owner_waits(text) from public;
