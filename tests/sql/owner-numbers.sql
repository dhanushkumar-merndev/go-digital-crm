-- Business Owner numbers (migrations 202612260013-0014): they equal the records, stop at the right
-- people, and work for a dealership with nothing in it. Rolled back.
--
--   npm run test:owner:sql

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;
create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin if ok is not true then raise exception 'FAILED: %', label; end if; return 'ok  ' || label; end $$;
-- Access checks need a real session row (rolled back with the test).
create function pg_temp.act_as(user_id uuid) returns void language plpgsql as $$
declare session uuid := gen_random_uuid();
begin
  insert into auth.sessions (id, user_id, created_at, updated_at, aal)
  values (session, user_id, now(), now(), 'aal2'::auth.aal_level);
  perform set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', session)::text, true);
end;
$$;
-- The error message a statement raises, or null when it succeeds.
create function pg_temp.error_of(statement text) returns text language plpgsql as $$
begin
  execute statement;
  return null;
exception when others then
  return sqlerrm;
end;
$$;
create function pg_temp.user_with(target_org uuid, target_role text) returns uuid language sql as $$
  select profile_row.id from public.profiles profile_row
  join public.user_role_assignments assignment_row
    on assignment_row.user_id = profile_row.id and assignment_row.active
  join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = target_role
  where profile_row.organization_id = target_org and profile_row.active
  order by profile_row.email limit 1
$$;

select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)' \gset
select pg_temp.user_with(:'org', 'business_owner') as owner, pg_temp.user_with(:'org', 'telecaller_bdc') as telecaller \gset
select date_trunc('month', timezone('Asia/Kolkata', now()))::date - 60 as day_from, timezone('Asia/Kolkata', now())::date as day_to \gset

-- Periods: a month so far is compared with the same days of the month before.
select pg_temp.expect((select from_day = '2026-11-01' and to_day = '2026-11-26' from app_private.owner_periods('2026-12-01', '2026-12-26') where kind = 'previous'), 'month so far against the same days');
select pg_temp.expect((select to_day = '2026-02-28' from app_private.owner_periods('2026-03-01', '2026-03-30') where kind = 'previous'), 'a short month never runs into the next one');
select pg_temp.expect((select to_day = '2026-10-31' from app_private.owner_periods('2026-11-01', '2026-11-30') where kind = 'previous'), 'a whole month against the whole month before');
select pg_temp.expect((select from_day = '2026-12-13' and to_day = '2026-12-19' from app_private.owner_periods('2026-12-20', '2026-12-26') where kind = 'previous'), 'seven days against the seven before');

select pg_temp.act_as(:'owner');
create temp table seen as select public.get_owner_overview(:'day_from', :'day_to') as o, public.get_owner_sales(:'day_from', :'day_to') as s, public.get_owner_attention() as a;

-- Every card equals the list behind it.
select pg_temp.expect(coalesce((o->'totals'->'current'->>k)::numeric, 0) = (public.get_owner_records(k, :'day_from', :'day_to')->>'total')::numeric, 'list equals card: ' || k)
from seen, unnest(array['leads', 'lost', 'test_drives', 'bookings', 'cancelled', 'delivered']) k;
select pg_temp.expect((a->k->>'count')::numeric = (public.get_owner_records(k)->>'total')::numeric, 'list equals card: ' || k)
from seen, unnest(array['late_cars', 'no_car', 'old_stock', 'complaints', 'approvals', 'followups', 'unanswered', 'low_reviews']) k;
-- And equals the tables.
select pg_temp.expect(coalesce((o->'totals'->'current'->>'delivered')::int, 0) = (select count(*) from public.delivery_cases
  where organization_id = :'org' and deleted_at is null and status = 'DELIVERED' and (delivered_at at time zone 'Asia/Kolkata')::date between :'day_from' and :'day_to'), 'delivered counts the handover day') from seen;
select pg_temp.expect(coalesce((o->'totals'->'current'->>'collected')::numeric, 0) = (select coalesce(sum(amount), 0) from public.booking_payments
  where organization_id = :'org' and deleted_at is null and (received_at at time zone 'Asia/Kolkata')::date between :'day_from' and :'day_to'), 'money received equals the payments') from seen;
-- Days and showrooms add up to the total.
select pg_temp.expect((select coalesce(sum((d->>'leads')::int), 0) from jsonb_array_elements(o->'daily') d) = (o->'totals'->'current'->>'leads')::int, 'days add up') from seen;
select pg_temp.expect((select coalesce(sum((b->'current'->>'bookings')::int), 0) from jsonb_array_elements(o->'branches') b) = (o->'totals'->'current'->>'bookings')::int, 'showrooms add up') from seen;
select pg_temp.expect((select (f->>'leads')::int >= (f->>'contacted')::int and (f->>'contacted')::int >= (f->>'sales')::int and (f->>'sales')::int >= (f->>'test_drive')::int
  and (f->>'test_drive')::int >= (f->>'quotation')::int and (f->>'quotation')::int >= (f->>'booking')::int and (f->>'booking')::int >= (f->>'delivered')::int from (select o->'funnel' as f) x), 'the funnel only gets narrower') from seen;
select pg_temp.expect((select sum((r->>'leads')::int) from jsonb_array_elements(s->'sources') r) <= (o->'totals'->'current'->>'leads')::int, 'sources are part of the leads') from seen;

-- Money, Stock, Operations, Bookings & Delivery (202612280001-0002): every bar equals its list.
create temp table pages as select public.get_owner_money(:'day_from', :'day_to') as m, public.get_owner_stock() as s,
  public.get_owner_operations(:'day_from', :'day_to') as o, public.get_owner_deliveries(:'day_from', :'day_to') as d;
create function pg_temp.listed(kind text, value text default null) returns numeric language sql as $$
  select (public.get_owner_records(kind, (date_trunc('month', timezone('Asia/Kolkata', now()))::date - 60), timezone('Asia/Kolkata', now())::date, null, value)->>'total')::numeric $$;
select pg_temp.expect((x->>'count')::numeric = pg_temp.listed('mode', x->>'name'), 'payments list: ' || (x->>'name')) from pages, jsonb_array_elements(m->'modes') x;
select pg_temp.expect((select coalesce(sum((x->>'amount')::numeric), 0) from jsonb_array_elements(pages.m->'modes') x) = coalesce((seen.o->'totals'->'current'->>'collected')::numeric, 0), 'payment types add up to money received') from pages, seen;
select pg_temp.expect((m->'due'->>'delivered_cars')::numeric = pg_temp.listed('due', 'DELIVERED') and (m->'due'->>'open_cars')::numeric = pg_temp.listed('due', 'OPEN'), 'due list') from pages;
select pg_temp.expect((select sum((x->>'open')::numeric + (x->>'delivered')::numeric) from jsonb_array_elements(m->'due'->'bands') x) = (m->'due'->>'open')::numeric + (m->'due'->>'delivered')::numeric, 'due by age adds up') from pages;
select pg_temp.expect((m->'loans'->>'count')::numeric = pg_temp.listed('loans'), 'loans list') from pages;
select pg_temp.expect((x->>'count')::numeric = pg_temp.listed('loans', x->>'band'), 'loans list: ' || (x->>'band')) from pages, jsonb_array_elements(m->'loans'->'bands') x;
select pg_temp.expect((m->'cancelled'->>'count')::numeric = pg_temp.listed('cancelled_on'), 'cancelled list') from pages;
select pg_temp.expect((x->>'count')::numeric = pg_temp.listed('cancelled_on', x->>'name'), 'cancelled list: ' || (x->>'name')) from pages, jsonb_array_elements(m->'cancelled'->'reasons') x;
select pg_temp.expect((x->>'cases')::numeric = pg_temp.listed('payouts', x->>'name'), 'payout list: ' || (x->>'name')) from pages, jsonb_array_elements(m->'payouts'->'parties') x;
select pg_temp.expect((s->>'cars')::numeric = pg_temp.listed('stock') and (s->>'over_60')::numeric = pg_temp.listed('stock', 'over 60'), 'stock list') from pages;
select pg_temp.expect((s->>'over_90')::numeric = pg_temp.listed('stock', 'over 90'), 'over 90 days list') from pages;
select pg_temp.expect((x->>'cars')::numeric = pg_temp.listed('stock', x->>'name'), 'stock list: ' || (x->>'name')) from pages, jsonb_array_elements(s->'models') x;
select pg_temp.expect((s->>'waiting')::numeric = pg_temp.listed('pending_cars', 'CAR'), 'waiting for a car: Stock and Bookings agree') from pages;
select pg_temp.expect((x->>'open')::numeric = pg_temp.listed('operations', x->>'key') and (x->>'late')::numeric = pg_temp.listed('operations', (x->>'key') || ':late'), 'department list: ' || (x->>'key')) from pages, jsonb_array_elements(o->'departments') x;
select pg_temp.expect((st->>'count')::numeric = pg_temp.listed('operations', (x->>'key') || ':' || (st->>'stage')), 'step list: ' || (x->>'key') || ' ' || (st->>'stage')) from pages, jsonb_array_elements(o->'departments') x, jsonb_array_elements(x->'stages') st;
select pg_temp.expect((select sum((x->>'not_taken')::numeric) from jsonb_array_elements(o->'departments') x) = pg_temp.listed('operations', 'free'), 'nobody has taken it') from pages;
select pg_temp.expect((d->>'waiting')::numeric = pg_temp.listed('pending_cars') and (d->>'late')::numeric = pg_temp.listed('pending_cars', 'late'), 'waiting customers list') from pages;
select pg_temp.expect((x->>'cars')::numeric = pg_temp.listed('pending_cars', x->>'key'), 'held back list: ' || (x->>'key')) from pages, jsonb_array_elements(d->'reasons') x;
select pg_temp.expect((x->>'cars')::numeric = pg_temp.listed('pending_cars', x->>'band'), 'waited list: ' || (x->>'band')) from pages, jsonb_array_elements(d->'bands') x;
select pg_temp.expect((select sum((x->>'cars')::numeric) from jsonb_array_elements(d->'reasons') x) = (d->>'waiting')::numeric, 'every waiting car has one reason') from pages;

-- Add-on sales, Customers, People, Marketing (202612280003).
create temp table more as select public.get_owner_addons(:'day_from', :'day_to') as a, public.get_owner_customers(:'day_from', :'day_to') as c,
  public.get_owner_people(:'day_from', :'day_to') as p, public.get_owner_marketing(:'day_from', :'day_to') as k;
create function pg_temp.in_period(kind text, day_from date, day_to date, value text default null) returns numeric language sql as $$
  select (public.get_owner_records(kind, day_from, day_to, null, value)->>'total')::numeric $$;
select pg_temp.expect((a->'periods'->'current'->>'cars')::numeric = pg_temp.in_period('delivered', :'day_from', :'day_to'), 'add-ons count the same delivered cars') from more;
select pg_temp.expect((a->'periods'->'current'->>addon)::numeric = pg_temp.in_period('addons', :'day_from', :'day_to', addon)
  and (a->'periods'->'current'->>'cars')::numeric - (a->'periods'->'current'->>addon)::numeric = pg_temp.in_period('addons', :'day_from', :'day_to', 'no:' || addon), 'took and did not take: ' || addon)
from more, unnest(array['finance', 'insurance', 'accessories', 'exchange']) addon;
select pg_temp.expect((select coalesce(sum((x->>'cars')::numeric), 0) from jsonb_array_elements(a->'branches') x) = (a->'periods'->'current'->>'cars')::numeric, 'add-on showrooms add up') from more;
select pg_temp.expect((c->'periods'->'current'->>'reviews')::numeric = pg_temp.in_period('reviews', :'day_from', :'day_to')
  and (c->'periods'->'current'->>'answered')::numeric = pg_temp.in_period('scores', :'day_from', :'day_to')
  and (c->'periods'->'current'->>'unhappy')::numeric = pg_temp.in_period('scores', :'day_from', :'day_to', 'unhappy'), 'reviews and scores lists') from more;
select pg_temp.expect((c->'complaints'->>'open')::numeric = pg_temp.listed('open_complaints') and (c->'complaints'->>'late')::numeric = pg_temp.listed('open_complaints', 'late'), 'complaints list') from more;
select pg_temp.expect((x->>'open')::numeric = pg_temp.listed('open_complaints', x->>'name'), 'complaints list: ' || (x->>'name')) from more, jsonb_array_elements(c->'complaints'->'categories') x;
select pg_temp.expect((x->>'cases')::numeric = pg_temp.listed('renewals', x->>'status'), 'renewals list: ' || (x->>'status')) from more, jsonb_array_elements(c->'renewals') x;
select pg_temp.expect((c->>'renewals_late')::numeric = pg_temp.listed('renewals', 'late'), 'late renewals list') from more;
select pg_temp.expect(bool_and((x->>'overdue')::numeric = pg_temp.listed('person_overdue', x->>'user_id')), 'overdue list of every person') from more, jsonb_array_elements(p->'people') x;
select pg_temp.expect(bool_and((x->>'bookings')::numeric = pg_temp.in_period('consultant', :'day_from', :'day_to', x->>'user_id')), 'bookings list of every person') from more, jsonb_array_elements(p->'people') x where x->>'role' = 'sales_consultant';
select pg_temp.expect((p->>'orphans')::numeric = pg_temp.listed('orphans'), 'leads left behind list') from more;
select pg_temp.expect((select coalesce(sum((x->>'leads')::numeric), 0) from jsonb_array_elements(k->'daily') x) = (k->'periods'->'current'->>'leads')::numeric, 'online leads add up by day') from more;
select pg_temp.expect((x->>'leads')::numeric = pg_temp.in_period('campaign', :'day_from', :'day_to', x->>'name'), 'campaign list: ' || (x->>'name')) from more, jsonb_array_elements(k->'campaigns') x;
select pg_temp.expect((x->>'leads')::numeric = pg_temp.in_period('source', :'day_from', :'day_to', x->>'name'), 'source list: ' || (x->>'name')) from more, jsonb_array_elements(k->'sources') x where (x->>'leads')::numeric > 0;
select pg_temp.expect(coalesce((k->'periods'->'current'->>'spend')::numeric, 0) = coalesce((select sum(m.spend_amount) from public.marketing_campaign_daily_metrics m join public.marketing_campaigns g on g.id = m.campaign_id and g.deleted_at is null
  where m.organization_id = :'org' and m.metric_date between :'day_from' and :'day_to'), 0), 'ad spend equals the ad reports') from more;

-- A lead typed in by hand has no waiting time.
select branch_id as one_branch from public.leads where organization_id = :'org' and deleted_at is null and source = 'Manual' and first_contacted_at is not null order by created_at desc limit 1 \gset
set local session_replication_role = replica;
update public.leads set source = 'Manual' where organization_id = :'org' and created_at >= :'day_from'::date - 1;
set local session_replication_role = origin;
select pg_temp.expect(public.get_owner_overview(:'day_from', :'day_to')->>'response_minutes' is null, 'typed-in leads have no first-reply time');

-- One showroom only.
select pg_temp.expect((select bool_and(r->>'branch' = (select name from public.branches where id = :'one_branch')) from jsonb_array_elements(public.get_owner_records('leads', :'day_from', :'day_to', :'one_branch')->'rows') r), 'one showroom shows only its own leads');
select id as foreign_branch from public.branches where organization_id <> :'org' limit 1 \gset
select pg_temp.expect(pg_temp.error_of(format('select public.get_owner_overview(%L, %L, %L)', :'day_from', :'day_to', :'foreign_branch')) = 'SHOWROOM_OUT_OF_SCOPE', 'another dealership''s showroom is refused');
select pg_temp.expect(pg_temp.error_of(format('select public.get_owner_overview(%L, %L)', '2020-01-01', '2026-12-01')) = 'INVALID_OVERVIEW_WINDOW', 'a period over 400 days is refused');
select pg_temp.expect(pg_temp.error_of($$select public.get_owner_records('users')$$) = 'INVALID_RECORD_KIND', 'an unknown list is refused');

-- Only the people who run the dealership.
create function pg_temp.check_refused(org uuid) returns setof text language plpgsql as $$
declare role_name text; statement text; person uuid;
begin
  foreach role_name in array array['telecaller_bdc', 'sales_consultant', 'team_manager', 'showroom_manager', 'finance_executive', 'delivery_executive'] loop
    person := pg_temp.user_with(org, role_name);
    perform pg_temp.expect(person is not null, 'a test person exists for ' || role_name);
    perform pg_temp.act_as(person);
    foreach statement in array array['get_owner_overview(current_date, current_date)', 'get_owner_sales(current_date, current_date)',
      'get_owner_attention()', 'get_owner_records(''bookings'')', 'get_business_showroom_analytics(30)', 'get_business_operations_overview()',
      'get_business_sales_overview(30)', 'get_business_showroom_performance(30)'] loop
      perform pg_temp.expect(pg_temp.error_of('select public.' || statement) = 'OWNER_OVERVIEW_ACCESS_REQUIRED', role_name || ' is refused: ' || statement);
    end loop;
    return next 'ok  refused everywhere: ' || role_name;
  end loop;
end $$;
select pg_temp.check_refused(:'org');

-- A dealership with nothing in it still opens.
select pg_temp.act_as(:'owner');
set local session_replication_role = replica;
update public.leads set deleted_at = now() where organization_id = :'org' and deleted_at is null;
set local session_replication_role = origin;
set local session_replication_role = replica;
update public.bookings set deleted_at = now() where organization_id = :'org' and deleted_at is null;
set local session_replication_role = origin;
select pg_temp.expect((public.get_owner_overview('2025-01-01', '2025-01-31')->'funnel'->>'leads')::int = 0
  and public.get_owner_sales('2025-01-01', '2025-01-31')->'sources' = '[]'::jsonb, 'nothing yet gives zeros and empty lists');

-- The dealership is empty by now: every page still answers.
select pg_temp.act_as(:'owner');
select pg_temp.expect(public.get_owner_money(:'day_from', :'day_to') is not null and public.get_owner_stock() is not null and public.get_owner_operations(:'day_from', :'day_to') is not null
  and public.get_owner_deliveries(:'day_from', :'day_to') is not null and public.get_owner_addons(:'day_from', :'day_to') is not null and public.get_owner_customers(:'day_from', :'day_to') is not null
  and public.get_owner_people(:'day_from', :'day_to') is not null and public.get_owner_marketing(:'day_from', :'day_to') is not null, 'every page opens with nothing in it');
-- The owner reads and does not edit: no manage right is left, and Client Admins can still be created.
select pg_temp.expect(not exists (select 1 from public.role_permissions rp join public.roles r on r.id = rp.role_id join public.permissions p on p.id = rp.permission_id
  where r.role_key = 'business_owner' and (p.permission_key like '%.manage' or p.permission_key ~ '\.(create|update|assign|move|allocate|send|link)$')), 'the owner has no editing right');
select pg_temp.expect(app_private.has_permission(:'org', 'inventory.view') and not app_private.has_permission(:'org', 'inventory.update'), 'the owner sees stock and cannot change it');
select pg_temp.expect((app_private.assert_tenant_user_assignment(:'owner', (select id from public.roles where organization_id = :'org' and role_key = 'client_admin'), 'ALL_BRANCHES', null, '{}', '{}', 'CLIENT_ADMIN_BOOTSTRAP')->>'role_key') = 'client_admin', 'the owner still creates Client Admins');
-- Same doors as the other owner pages.
select pg_temp.act_as(:'telecaller');
select pg_temp.expect(pg_temp.error_of(format('select public.%s', f)) = 'OWNER_OVERVIEW_ACCESS_REQUIRED', 'telecaller refused: ' || f)
from unnest(array['get_owner_money(current_date, current_date)', 'get_owner_stock()', 'get_owner_operations(current_date, current_date)', 'get_owner_deliveries(current_date, current_date)', $$get_owner_records('due')$$,
  'get_owner_addons(current_date, current_date)', 'get_owner_customers(current_date, current_date)', 'get_owner_people(current_date, current_date)', 'get_owner_marketing(current_date, current_date)']) f;
rollback;
