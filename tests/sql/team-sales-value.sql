-- What each person sold (migrations 202612280007-0008): equals the bookings and their final quotations,
-- and only for the caller's own teams. Rolled back.
--
--   npm run test:team-sales:sql

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;
create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin if ok is not true then raise exception 'FAILED: %', label; end if; return 'ok  ' || label; end $$;
create function pg_temp.act_as(user_id uuid) returns void language plpgsql as $$
declare session uuid := gen_random_uuid();
begin
  insert into auth.sessions (id, user_id, created_at, updated_at, aal) values (session, user_id, now(), now(), 'aal2'::auth.aal_level);
  perform set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated', 'aal', 'aal2', 'session_id', session)::text, true);
end $$;
create function pg_temp.error_of(statement text) returns text language plpgsql as $$
begin execute statement; return null; exception when others then return sqlerrm; end $$;
create function pg_temp.user_with(target_org uuid, target_role text) returns uuid language sql as $$
  select p.id from public.profiles p join public.user_role_assignments a on a.user_id = p.id and a.active
  join public.roles r on r.id = a.role_id and r.role_key = target_role
  where p.organization_id = target_org and p.active order by p.email limit 1 $$;

select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)' \gset
-- The team with the most booked cars, and a branch its manager has no team in.
select t.manager_id as manager, t.id as team from public.teams t join public.bookings b on b.team_id = t.id
where t.organization_id = :'org' and t.active and t.manager_id is not null group by 1, 2 order by count(*) desc limit 1 \gset
select id as other_branch from public.branches b where organization_id = :'org'
  and not exists (select 1 from public.teams t where t.branch_id = b.id and t.manager_id = :'manager') limit 1 \gset
select pg_temp.user_with(:'org', 'telecaller_bdc') as telecaller, pg_temp.user_with(:'org', 'showroom_manager') as sales_manager,
  '2026-01-01'::date as day_from, timezone('Asia/Kolkata', now())::date as day_to \gset

select pg_temp.act_as(:'manager');
create temp table seen as select public.get_team_sales_value(:'day_from', :'day_to') as v,
  public.get_team_manager_performance((:'day_to'::date - :'day_from'::date) + 1) as p;
select pg_temp.expect((v->>'cars')::int > 0, 'there are cars to count') from seen;
select pg_temp.expect((v->>'cars')::int = (p->'kpis'->>'bookings')::int, 'cars equal the Bookings card') from seen;
select pg_temp.expect(bool_and((person->>'cars')::int = (member->>'bookings')::int), 'each person equals the leaderboard')
from seen, jsonb_array_elements(v->'people') person join jsonb_array_elements((select p->'leaderboard' from seen)) member on member->>'user_id' = person->>'user_id';
select pg_temp.expect((v->>'total')::numeric = (v->>'own_sale')::numeric + (v->>'charges')::numeric, 'own sale and passed-on charges make the total') from seen;
select pg_temp.expect((v->>'total')::numeric = (select sum((person->>'total')::numeric) from jsonb_array_elements(v->'people') person), 'people add up to the total') from seen;
select pg_temp.expect(v::text !~* 'cost', 'the purchase cost is never sent') from seen;
select pg_temp.expect(public.get_team_sales_value('2020-01-01', '2020-01-31')->>'cars' = '0', 'an empty period is zero');
-- A cancelled booking leaves the figures.
create temp table one as select b.id, b.total_value from public.bookings b join public.team_members m on m.user_id = b.assigned_user_id and m.team_id = b.team_id and m.active
  join public.profiles p on p.id = m.user_id and p.active
  where b.team_id = :'team' and b.status <> 'CANCELLED' and b.deleted_at is null and b.created_at >= '2026-01-01' limit 1;
set local session_replication_role = replica;
update public.bookings set status = 'CANCELLED' where id = (select id from one);
set local session_replication_role = origin;
select pg_temp.expect((public.get_team_sales_value(:'day_from', :'day_to')->>'total')::numeric = (v->>'total')::numeric - (select total_value from one), 'a cancelled booking is taken out') from seen;

select pg_temp.expect(pg_temp.error_of(format('select public.get_team_sales_value(%L, %L, %L)', :'day_from', :'day_to', :'other_branch')) = 'TEAM_SALES_VALUE_DENIED', 'a branch without their team is refused');
select pg_temp.expect(pg_temp.error_of('select public.get_team_sales_value(''2026-02-01'', ''2026-01-01'')') = 'INVALID_PERIOD', 'a backwards period is refused');
select pg_temp.act_as(:'telecaller');
select pg_temp.expect(pg_temp.error_of(format('select public.get_team_sales_value(%L, %L)', :'day_from', :'day_to')) = 'TEAM_SALES_VALUE_DENIED', 'a telecaller is refused');
select pg_temp.act_as(:'sales_manager');
select pg_temp.expect((public.get_team_sales_value(:'day_from', :'day_to')->>'cars')::int = (public.get_team_manager_performance((:'day_to'::date - :'day_from'::date) + 1)->'kpis'->>'bookings')::int, 'the Sales Manager sees their showroom');

-- Profit: the car's price less its discount less its cost, for cars with a cost only.
create temp table car as select b.id, a.stock_unit_id, b.assigned_user_id,
    (select coalesce(sum(i.quantity * i.unit_price) filter (where i.item_type = 'VEHICLE'), 0) + coalesce(sum(i.adjustment) filter (where i.item_type in ('VEHICLE', 'DISCOUNT')), 0)
     from public.quotation_items i where i.quotation_id = b.quotation_id and i.deleted_at is null) as price
  from public.bookings b join public.stock_allocations a on a.booking_id = b.id and a.status <> 'RELEASED'
  join public.team_members m on m.user_id = b.assigned_user_id and m.team_id = b.team_id and m.active join public.profiles p on p.id = m.user_id and p.active
  where b.team_id = :'team' and b.status <> 'CANCELLED' and b.deleted_at is null and b.created_at >= '2026-01-01'
    and exists (select 1 from public.quotation_items i where i.quotation_id = b.quotation_id and i.item_type = 'VEHICLE' and i.deleted_at is null) limit 1;
select pg_temp.expect(count(*) = 1, 'a booked car to give a cost') from car;
set local session_replication_role = replica;
update public.stock_units u set purchase_cost = null from public.stock_allocations a where a.stock_unit_id = u.id and a.organization_id = :'org';
set local session_replication_role = origin;
select pg_temp.act_as(:'manager');
select pg_temp.expect(v->'profit' = 'null'::jsonb and v->>'profit_cars' = '0', 'no cost recorded: no profit figure, not zero') from (select public.get_team_sales_value(:'day_from', :'day_to') as v) x;
set local session_replication_role = replica;
update public.stock_units set purchase_cost = 700000 where id = (select stock_unit_id from car);
set local session_replication_role = origin;
select pg_temp.expect((v->>'profit')::numeric = (select price - 700000 from car) and v->>'profit_cars' = '1' and v->>'sees_profit' = 'true' and v->'setting' = 'null'::jsonb, 'a Team Manager sees the profit') from (select public.get_team_sales_value(:'day_from', :'day_to') as v) x;
select pg_temp.expect(pg_temp.error_of('select public.save_sales_profit_setting(true, 0)') = 'GM_ONLY', 'a Team Manager cannot change the switch');
select pg_temp.act_as(pg_temp.user_with(:'org', 'gm_sales'));
select (public.get_team_sales_value(:'day_from', :'day_to')->'setting'->>'version') as version \gset
select public.save_sales_profit_setting(false, :version);
select pg_temp.expect(pg_temp.error_of('select public.save_sales_profit_setting(true, -1)') = 'SETTING_VERSION_CONFLICT', 'an old copy is refused');
select pg_temp.expect(v->>'sees_profit' = 'true' and v->'setting'->>'managers_see_profit' = 'false' and (v->>'profit_cars')::int >= 1, 'the GM still sees it when off') from (select public.get_team_sales_value(:'day_from', :'day_to') as v) x;
select pg_temp.expect(count(*) = 1, 'the change is in the audit log') from public.audit_logs where organization_id = :'org' and action = 'sales.profit_visibility_changed' and created_at = now();
select pg_temp.act_as(:'manager');
select pg_temp.expect(v->>'sees_profit' = 'false' and v->'profit' = 'null'::jsonb and v->>'profit_cars' = '0' and not exists (select 1 from jsonb_array_elements(v->'people') q where q->'profit' <> 'null'::jsonb), 'off: a Team Manager gets no profit at all') from (select public.get_team_sales_value(:'day_from', :'day_to') as v) x;
select pg_temp.act_as(:'sales_manager');
select pg_temp.expect(public.get_team_sales_value(:'day_from', :'day_to')->>'sees_profit' = 'false', 'off: nor does the Sales Manager');
rollback;
