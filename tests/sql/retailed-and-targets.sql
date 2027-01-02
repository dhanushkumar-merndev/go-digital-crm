-- Retailed beside Bookings for every role, targets that roll up, and what became of Meta's leads
-- (migrations 202612290001-0003). Rolled back.
--
--   npm run test:retailed-targets:sql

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
-- One figure of a roll-up answer.
create function pg_temp.fig(answer jsonb, metric text, side text) returns numeric language sql as $$
  select coalesce((answer->'totals'->metric->>side)::numeric, 0)
$$;

select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)' \gset
select date_trunc('month', timezone('Asia/Kolkata', now()))::date as month_from, timezone('Asia/Kolkata', now())::date as day_to \gset
select :'month_from'::timestamp at time zone 'Asia/Kolkata' as range_start, (:'month_from'::date + interval '1 month')::timestamp at time zone 'Asia/Kolkata' as range_end \gset
select pg_temp.user_with(:'org', 'business_owner') as owner, pg_temp.user_with(:'org', 'gm_sales') as gm,
  pg_temp.user_with(:'org', 'client_admin') as admin, pg_temp.user_with(:'org', 'telecaller_bdc') as telecaller,
  pg_temp.user_with(:'org', 'finance_executive') as finance,
  (select p.id from public.profiles p where p.email = 'team-manager@demo.go-digital.invalid') as tm,
  (select p.id from public.profiles p where p.email = 'showroom-manager@demo.go-digital.invalid') as sm \gset

-- Every active consultant gets a target of 4 bookings and 3 retailed for this month.
delete from public.targets where organization_id = :'org' and user_id is not null and period_start = :'month_from';
insert into public.targets (organization_id, branch_id, team_id, user_id, metric, target_value, period_start, period_end)
select distinct on (m.user_id, x.metric) :'org'::uuid, t.branch_id, t.id, m.user_id, x.metric, x.value, :'month_from'::date, (:'month_from'::date + interval '1 month')::date - 1
from public.team_members m join public.teams t on t.id = m.team_id and t.active join public.profiles p on p.id = m.user_id and p.active
cross join (values ('BOOKING', 4), ('RETAIL', 3)) x(metric, value)
where m.organization_id = :'org' and m.active and m.member_type = 'SALES_CONSULTANT' order by m.user_id, x.metric, m.team_id;

-- 1. The retail rule: paid in full, on the day the last payment came, never a cancelled booking.
create temp table picked as select b.id, b.branch_id, b.team_id, b.assigned_user_id, b.total_value, b.customer_id from public.bookings b
where b.organization_id = :'org' and b.deleted_at is null and b.status = 'CONFIRMED' and b.total_value > 0
  and b.assigned_user_id in (select m.user_id from public.team_members m join public.teams t on t.id = m.team_id where t.manager_id = :'tm' and m.active and m.member_type = 'SALES_CONSULTANT')
  and not exists (select 1 from app_private.retail_rows(:'org', '2000-01-01', 'infinity') r where r.booking_id = b.id)
order by b.created_at desc limit 1;
select pg_temp.expect((select count(*) from picked) = 1, 'a booking that is not fully paid');
select count(*) as retailed_before from app_private.retail_rows(:'org', :'range_start', :'range_end') \gset
create temp table due as select picked.id, picked.total_value - coalesce((select sum(p.amount) from public.booking_payments p where p.booking_id = picked.id and p.deleted_at is null), 0) as amount from picked;
insert into public.booking_payments (organization_id, branch_id, booking_id, amount, payment_mode, received_at, received_by, request_id)
select :'org', picked.branch_id, picked.id, due.amount - 1, 'CASH', now(), :'admin', gen_random_uuid() from picked join due on due.id = picked.id;
select pg_temp.expect((select count(*) from app_private.retail_rows(:'org', :'range_start', :'range_end')) = :retailed_before, 'one rupee short is not retailed');
insert into public.booking_payments (organization_id, branch_id, booking_id, amount, payment_mode, received_at, received_by, request_id)
select :'org', picked.branch_id, picked.id, 1, 'CASH', now(), :'admin', gen_random_uuid() from picked;
select pg_temp.expect((select count(*) from app_private.retail_rows(:'org', :'range_start', :'range_end')) = :retailed_before + 1, 'paid in full is retailed');
select pg_temp.expect((select r.value = picked.total_value from app_private.retail_rows(:'org', :'range_start', :'range_end') r join picked on picked.id = r.booking_id), 'retailed value is the price of the car');

-- 2. The same number for every role, each inside their own part of the dealership.
select pg_temp.act_as(:'tm');
create temp table as_tm as select public.get_target_progress() as progress, public.get_team_manager_performance(9999, 'Asia/Kolkata', null) as performance, app_private.tenant_performance_dashboard(30, 'Asia/Kolkata', true) as dashboard;
select pg_temp.expect(progress->>'level' = 'PEOPLE', 'Team Manager sees people') from as_tm;
select pg_temp.expect(pg_temp.fig(progress, 'BOOKING', 'target') = 4 * jsonb_array_length(progress->'rows') and jsonb_array_length(progress->'rows') > 0, 'Team Manager target is the sum of their consultants') from as_tm;
select pg_temp.expect(pg_temp.fig(progress, 'RETAIL', 'actual') >= 1 and (progress->>'retail_value')::numeric >= (select total_value from picked), 'Team Manager sees retailed cars and their value') from as_tm;
select pg_temp.expect((performance->'kpis'->>'retailed')::int = (select sum((x->>'retailed')::int) from jsonb_array_elements(performance->'leaderboard') x)
  and (performance->'kpis'->>'retailed')::int >= 1 and (performance->'kpis'->>'booking_value')::numeric > 0, 'Team Performance: retailed and amount, people add up') from as_tm;
select pg_temp.expect((dashboard->'kpis'->>'retailed_month')::int >= 1 and (dashboard->'kpis'->>'booking_value_month')::numeric >= 0, 'Team Manager dashboard has retailed and amount') from as_tm;

select pg_temp.act_as(:'sm');
create temp table as_sm as select public.get_target_progress() as progress, public.get_showroom_target_workspace(:'month_from', null, 'Asia/Kolkata') as targets, public.get_showroom_sales_team_workspace(30, 1, 25, 'Asia/Kolkata', null) as teams;
select pg_temp.expect(progress->>'level' = 'TEAMS', 'Sales Manager sees teams') from as_sm;
select pg_temp.expect(pg_temp.fig(progress, 'BOOKING', 'target') = (select sum((x->'metrics'->'BOOKING'->>'target')::numeric) from jsonb_array_elements(progress->'rows') x), 'showroom target is the sum of its teams') from as_sm;
select pg_temp.expect((select (x->'metrics'->'BOOKING'->>'target')::numeric from as_sm, jsonb_array_elements(progress->'rows') x where x->>'id' = (select team_id::text from picked))
  = (select sum((x->'metrics'->'BOOKING'->>'target')::numeric) from as_tm, jsonb_array_elements(progress->'rows') x where x->>'detail' = (select name from public.teams where id = (select team_id from picked))), 'a team is the same number for its Team Manager and the Sales Manager');
select pg_temp.expect(not (targets->'kpis'->>'planned')::boolean and (targets->'kpis'->>'booking_target')::numeric > 0, 'Showroom Targets uses the roll-up') from as_sm;
select pg_temp.expect((teams->'kpis'->>'retailed')::int >= 0 and (teams->'kpis'->>'sales_value')::numeric >= 0, 'Sales Teams has retailed and amount') from as_sm;

select pg_temp.act_as(:'gm');
create temp table as_gm as select public.get_target_progress() as progress, public.get_gm_target_workspace(:'month_from', 'Asia/Kolkata') as targets, public.get_gm_sales_analytics_workspace(30, 'Asia/Kolkata') as analytics;
select pg_temp.expect(progress->>'level' = 'BRANCHES', 'GM sees showrooms') from as_gm;
select pg_temp.expect((targets->'kpis'->>'booking_target')::numeric = pg_temp.fig(progress, 'BOOKING', 'target') and (targets->'kpis'->>'retailed')::numeric = pg_temp.fig(progress, 'RETAIL', 'actual'), 'GM Targets is the same roll-up') from as_gm;
select pg_temp.expect((analytics->'kpis'->>'retailed')::int = (select sum((x->>'retailed')::int) from jsonb_array_elements(analytics->'branches') x)
  and (analytics->'kpis'->>'booking_value')::numeric = (select sum((x->>'booking_value')::numeric) from jsonb_array_elements(analytics->'branches') x), 'GM analytics: showrooms add up') from as_gm;

select pg_temp.act_as(:'owner');
create temp table as_owner as select public.get_target_progress() as progress, public.get_owner_overview(:'month_from', :'day_to') as overview;
select pg_temp.expect(jsonb_array_length(progress->'rows') = (select count(*) from public.branches b where b.organization_id = :'org' and b.active and b.deleted_at is null), 'Business Owner always sees every showroom') from as_owner;
select pg_temp.expect(pg_temp.fig(progress, 'BOOKING', 'target') = 4 * (select sum((x->>'people')::int) from jsonb_array_elements(progress->'rows') x), 'dealership target is the sum of all consultants') from as_owner;
select pg_temp.expect((overview->'month'->>'target_units')::numeric = pg_temp.fig(progress, 'BOOKING', 'target') and (overview->'month'->>'booked')::numeric = pg_temp.fig(progress, 'BOOKING', 'actual'), 'the owner''s month ring is the same target and bookings') from as_owner;
select pg_temp.expect((overview->'totals'->'current'->>'retailed')::int = (public.get_owner_records('retailed', :'month_from', :'day_to')->>'total')::int
  and (overview->'totals'->'current'->>'retailed')::int >= 1, 'owner card equals the list behind it') from as_owner;
select pg_temp.expect((progress->'telecallers') is not null, 'telecaller enquiries are kept apart') from as_owner;
select pg_temp.expect(coalesce((overview->'totals'->'current'->>'test_drives')::int, 0) = pg_temp.fig(progress, 'TEST_DRIVE', 'actual')::int
  and coalesce((overview->'totals'->'current'->>'test_drives')::int, 0) = (public.get_owner_records('test_drives', :'month_from', :'day_to')->>'total')::int, 'test drives done is one number on the card, the list and against target') from as_owner;

select pg_temp.act_as((select assigned_user_id from picked));
create temp table as_sc as select public.get_target_progress() as progress, public.get_sales_consultant_dashboard_summary('Asia/Kolkata') as summary, public.get_sales_consultant_performance(30, 'Asia/Kolkata') as performance;
select pg_temp.expect(progress->>'level' = 'SELF' and pg_temp.fig(progress, 'BOOKING', 'target') = 4, 'a consultant sees only their own target') from as_sc;
select pg_temp.expect((summary->'metrics'->'retailed_month'->>'value')::int >= 1, 'consultant dashboard has retailed') from as_sc;
select pg_temp.expect((summary->'metrics'->'target_achievement'->>'value')::numeric = round((summary->'metrics'->'bookings_month'->>'value')::numeric * 100 / 4, 1), 'target achievement reads the target the manager saved') from as_sc;
select pg_temp.expect((performance->'kpis'->>'retailed')::int >= 1 and performance->'kpis' ? 'booking_value', 'consultant performance has retailed and amount') from as_sc;

-- Someone leaves: their bookings stay with the team, on a line of their own, and their target goes.
update public.team_members set active = false where user_id = (select assigned_user_id from picked);
select pg_temp.act_as(:'tm');
create temp table as_tm_after as select public.get_target_progress() as progress;
select pg_temp.expect(pg_temp.fig(after.progress, 'RETAIL', 'actual') = pg_temp.fig(before.progress, 'RETAIL', 'actual') and pg_temp.fig(after.progress, 'BOOKING', 'actual') = pg_temp.fig(before.progress, 'BOOKING', 'actual'), 'the team keeps what a person who left sold') from as_tm before, as_tm_after after;
select pg_temp.expect(progress->'rows'->-1->>'name' = 'Not in a team now', 'and it is one line of its own') from as_tm_after;
select pg_temp.expect(pg_temp.fig(after.progress, 'BOOKING', 'target') = pg_temp.fig(before.progress, 'BOOKING', 'target') - 4, 'their target no longer counts') from as_tm before, as_tm_after after;
-- No consultant has a target: the Client Admin's plan for the showroom stands and says so.
delete from public.targets where organization_id = :'org' and user_id is not null and period_start = :'month_from';
insert into public.targets (organization_id, branch_id, metric, target_value, period_start, period_end)
select :'org', (select branch_id from picked), 'BOOKINGS', 40, :'month_from'::date, (:'month_from'::date + interval '1 month')::date - 1;
select pg_temp.act_as(:'owner');
select pg_temp.expect((p->>'planned')::boolean and pg_temp.fig(p, 'BOOKING', 'target') >= 40, 'without staff targets the planned showroom target stands') from (select public.get_target_progress() as p) x;

select pg_temp.act_as(:'finance');
select pg_temp.expect(pg_temp.error_of('select public.get_target_progress()') = 'STAFF_TARGET_ACCESS_REQUIRED', 'a department desk is refused the sales targets');

-- 3. Meta's leads: only leads Meta supplied, and each one is in exactly one place.
select pg_temp.act_as(pg_temp.user_with(:'org', 'digital_marketing_manager'));
create temp table meta as select public.get_meta_lead_results(:'day_to'::date - 365, :'day_to'::date, null) as m;
select pg_temp.expect((m->'totals'->>'leads')::int = (select count(*) from public.leads l left join public.connected_accounts a on a.id = l.connection_id
  where l.organization_id = :'org' and l.deleted_at is null and l.source in ('Facebook', 'Instagram') and (l.external_lead_id is not null or a.provider_key = 'meta')
  and app_private.can_access_branch(:'org', l.branch_id) and l.created_at >= (:'day_to'::date - 365)::timestamp at time zone 'Asia/Kolkata'), 'only the leads Meta supplied, in the showrooms this person has') from meta;
select pg_temp.expect((m->'totals'->>'leads')::int = (select sum((m->'totals'->>k)::int) from unnest(array['waiting', 'contacted', 'with_sales', 'booked', 'won', 'lost']) k), 'every lead is in exactly one place') from meta;
select pg_temp.expect((m->'totals'->>'leads')::int = (select sum((x->>'leads')::int) from jsonb_array_elements(m->'branches') x), 'showrooms add up') from meta;
select pg_temp.act_as(:'telecaller');
select pg_temp.expect(pg_temp.error_of(format('select public.get_meta_lead_results(%L, %L, null)', :'month_from', :'day_to')) = 'MARKETING_PERMISSION_REQUIRED', 'a telecaller is refused');
rollback;
