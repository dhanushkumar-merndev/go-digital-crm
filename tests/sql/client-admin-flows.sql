-- Client Admin features (2026-12-24): remove a connection, leave, lead routing, working hours, lists,
-- lead sources, custom fields on leads and bookings, setup checklist. Runs as demo users, rolled back.
--
--   npm run test:client-admin:sql
--
-- Each check prints "ok <what>"; the first failure stops the run with "FAILED: <what>".

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;

create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
  return 'ok  ' || label;
end;
$$;
create function pg_temp.expect_error(statement text, message text, label text) returns text language plpgsql as $$
begin
  begin
    execute statement;
  exception when others then
    if sqlerrm = message then return 'ok  ' || label; end if;
    raise exception 'FAILED: % (got %)', label, sqlerrm;
  end;
  raise exception 'FAILED: % (no error)', label;
end;
$$;
create function pg_temp.act_as(user_id uuid, level text default 'aal2') returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', level, 'session_id', (select s.id from auth.sessions s where s.user_id = act_as.user_id
      and s.aal::text = 'aal2' order by s.created_at desc limit 1))::text, true);
$$;
create function pg_temp.as_service() returns void language sql as $$
  select set_config('request.jwt.claims', '{"role":"service_role"}', true);
$$;

-- ------------------------------------------------------------------ setup
select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)' \gset
select id as ca from public.profiles where email = 'client-admin@demo.go-digital.invalid' \gset
select id as sa from public.profiles where email = 'system-administrator@demo.go-digital.invalid' \gset
select id as r_sa from public.roles where organization_id = :'org' and role_key = 'system_administrator' \gset
select id as r_tc from public.roles where organization_id = :'org' and role_key = 'telecaller_bdc' \gset
select id as r_sc from public.roles where organization_id = :'org' and role_key = 'sales_consultant' \gset
insert into auth.sessions (id, user_id, aal, created_at, updated_at) values
  (gen_random_uuid(), :'ca', 'aal2', now(), now()), (gen_random_uuid(), :'sa', 'aal2', now(), now());
select pg_temp.as_service();
update public.profiles p set active = false
from public.user_role_assignments a join public.roles r on r.id = a.role_id
where a.user_id = p.id and a.active and a.organization_id = :'org' and p.active
  and r.role_key in ('system_administrator', 'client_admin') and p.id not in (:'sa', :'ca');
delete from public.organization_role_seat_limits where organization_id = :'org';

-- New people, provisioned exactly as crm-api does it.
create function pg_temp.add_user(actor uuid, email text, role_id uuid, scope public.data_scope,
  branch uuid default null, branches uuid[] default '{}', mode text default 'USER_ADMIN', teams uuid[] default '{}')
returns uuid language plpgsql as $$
declare new_id uuid := gen_random_uuid();
begin
  perform pg_temp.as_service();
  insert into auth.users (id, email, email_confirmed_at) values (new_id, add_user.email, now());
  perform public.provision_tenant_user(actor, new_id, add_user.email, split_part(add_user.email, '@', 1),
    null, null, role_id, scope, branch, branches, teams, true, false, gen_random_uuid(), mode);
  return new_id;
end;
$$;

-- Two branches of their own, so the demo teams do not decide the results.
insert into public.branches (organization_id, code, name, active, address) values (:'org', 'CAT1', 'CA Test One', true, '{}') returning id as b1 \gset
insert into public.branches (organization_id, code, name, active, address) values (:'org', 'CAT2', 'CA Test Two', true, '{}') returning id as b2 \gset
insert into public.teams (organization_id, branch_id, name, fresh_assignment_mode, qualified_assignment_mode, active)
values (:'org', :'b1', 'CAT Alpha', 'ROUND_ROBIN', 'ROUND_ROBIN', true) returning id as t1 \gset
insert into public.teams (organization_id, branch_id, name, fresh_assignment_mode, qualified_assignment_mode, active)
values (:'org', :'b1', 'CAT Beta', 'LEAST_ASSIGNED', 'LEAST_ASSIGNED', true) returning id as t2 \gset
insert into public.teams (organization_id, branch_id, name, fresh_assignment_mode, qualified_assignment_mode, active)
values (:'org', :'b2', 'CAT Gamma', 'ROUND_ROBIN', 'ROUND_ROBIN', true) returning id as t3 \gset
select pg_temp.add_user(:'ca', 'cat-tc1@test.invalid', :'r_tc', 'OWN_RECORDS', teams => array[:'t1']::uuid[]) as tc1 \gset
select pg_temp.add_user(:'ca', 'cat-tc2@test.invalid', :'r_tc', 'OWN_RECORDS', teams => array[:'t1']::uuid[]) as tc2 \gset
select pg_temp.add_user(:'ca', 'cat-tc3@test.invalid', :'r_tc', 'OWN_RECORDS', teams => array[:'t2']::uuid[]) as tc3 \gset
select pg_temp.add_user(:'ca', 'cat-sc1@test.invalid', :'r_sc', 'OWN_RECORDS', teams => array[:'t1']::uuid[]) as sc1 \gset
select pg_temp.add_user(:'ca', 'cat-sc2@test.invalid', :'r_sc', 'OWN_RECORDS', teams => array[:'t1']::uuid[]) as sc2 \gset
select pg_temp.add_user(:'ca', 'cat-sa1@test.invalid', :'r_sa', 'ONE_BRANCH', :'b1') as sa1 \gset
insert into auth.sessions (id, user_id, aal, created_at, updated_at)
select gen_random_uuid(), u, 'aal2', now(), now() from unnest(array[:'tc1', :'tc2', :'tc3', :'sc1', :'sc2', :'sa1']::uuid[]) u;
select pg_temp.as_service();
insert into public.team_members (organization_id, team_id, user_id, member_type, eligible_for_fresh_leads, eligible_for_qualified_leads, active) values
  (:'org', :'t1', :'tc1', 'TELECALLER_BDC', true, false, true), (:'org', :'t1', :'tc2', 'TELECALLER_BDC', true, false, true),
  (:'org', :'t2', :'tc3', 'TELECALLER_BDC', true, false, true),
  (:'org', :'t1', :'sc1', 'SALES_CONSULTANT', false, true, true), (:'org', :'t1', :'sc2', 'SALES_CONSULTANT', false, true, true)
on conflict do nothing;
update public.team_members set active = true, eligible_for_fresh_leads = member_type = 'TELECALLER_BDC',
  eligible_for_qualified_leads = member_type = 'SALES_CONSULTANT' where team_id in (:'t1', :'t2');

insert into public.connected_accounts (organization_id, provider_key, display_name, scope_mode, status, external_account_id, created_by)
values (:'org', 'website', 'CAT site', 'ALL_BRANCHES', 'CONNECTED', 'cat-site', :'ca') returning id as conn \gset
create sequence pg_temp.n;
create function pg_temp.ingest(conn uuid, branch uuid, source text, campaign text, model text, phone text default null)
returns uuid language plpgsql as $$
declare k bigint := nextval('pg_temp.n');
begin
  perform pg_temp.as_service();
  return (public.ingest_provider_lead((select organization_id from public.connected_accounts where id = conn), conn, branch, null,
    'cat-' || k, source, null, campaign, 'Cat Lead', coalesce(phone, '98' || lpad(k::text, 8, '7')), null, null, model, '{}'::jsonb, gen_random_uuid()) ->> 'lead_id')::uuid;
end;
$$;
create function pg_temp.owner(lead uuid) returns uuid language sql as $$ select assigned_user_id from public.leads where id = lead $$;
create function pg_temp.team(lead uuid) returns uuid language sql as $$ select team_id from public.leads where id = lead $$;

-- ------------------------------------------------------------------ routing
select pg_temp.ingest(:'conn', :'b1', 'Facebook', null, null) as l0 \gset
select pg_temp.expect(pg_temp.team(:'l0') is null, 'two teams and no default: the lead has no team');
select pg_temp.ingest(:'conn', :'b2', 'Facebook', null, null) as l1 \gset
select pg_temp.expect(pg_temp.team(:'l1') = :'t3', 'the only team of a branch takes its leads');
select pg_temp.act_as(:'ca');
select pg_temp.expect(public.set_branch_default_team(:'b1', :'t1'), 'a default team is set');
select pg_temp.expect_error(format('select public.set_branch_default_team(%L, %L)', :'b1', :'t3'), 'ROUTING_TEAM_NOT_AVAILABLE', 'not a team of another branch');
select pg_temp.ingest(:'conn', :'b1', 'Facebook', null, null) as l2 \gset
select pg_temp.expect(pg_temp.team(:'l2') = :'t1' and pg_temp.owner(:'l2') in (:'tc1', :'tc2'), 'the default team gets the next lead and picks a telecaller');
select pg_temp.act_as(:'ca');
select public.save_lead_routing_rule(null, null, jsonb_build_object('name', 'Creta to Beta', 'branch_id', :'b1', 'model_contains', 'creta', 'team_id', :'t2'), gen_random_uuid()) ->> 'id' as r1 \gset
select public.save_lead_routing_rule(null, null, jsonb_build_object('name', 'Diwali to Gamma', 'campaign_contains', 'diwali', 'team_id', :'t3'), gen_random_uuid()) ->> 'id' as r2 \gset
select pg_temp.expect_error($q$select public.save_lead_routing_rule(null, null, '{"name":"Empty"}', gen_random_uuid())$q$, 'INVALID_ROUTING_RULE', 'a rule needs a condition');
select pg_temp.expect(public.test_lead_routing(:'b1', 'Website', null, 'Hyundai CRETA SX') ->> 'team_name' = 'CAT Beta', 'Test names the team');
select pg_temp.ingest(:'conn', :'b1', 'Website', 'Diwali 2026', 'New Creta') as l3 \gset
select pg_temp.expect(pg_temp.team(:'l3') = :'t2' and pg_temp.owner(:'l3') = :'tc3', 'the first matching rule wins');
select pg_temp.act_as(:'ca');
select pg_temp.expect(public.move_lead_routing_rule(:'r2', true), 'a rule moves up');
select pg_temp.ingest(:'conn', :'b1', 'Website', 'Diwali 2026', 'New Creta') as l4 \gset
select pg_temp.expect(pg_temp.team(:'l4') = :'t3' and (select branch_id from public.leads where id = :'l4') = :'b2', 'and now wins; the lead moves to that team''s branch');
select pg_temp.act_as(:'ca');
select pg_temp.expect_error(format('select public.save_lead_routing_rule(%L, 99, %L, gen_random_uuid())', :'r1', jsonb_build_object('name', 'Creta', 'model_contains', 'creta', 'team_id', :'t2')), 'ROUTING_RULE_CHANGED', 'an old version is refused');
select pg_temp.expect(public.delete_lead_routing_rule(:'r2'), 'a rule is removed');
select pg_temp.expect((public.route_leads_without_team(500) ->> 'moved')::int >= 1 and pg_temp.team(:'l0') = :'t1' and pg_temp.owner(:'l0') is not null, 'waiting leads without a team are routed and assigned');
select public.create_lead(:'org', :'b1', null, 'Walk-in', 'By hand', '9876501234') as l5 \gset
select pg_temp.expect(pg_temp.team(:'l5') = :'t1' and pg_temp.owner(:'l5') is not null, 'a lead added by hand without a team follows the same routing');
select pg_temp.act_as(:'sa1');
select pg_temp.expect_error(format('select public.save_lead_routing_rule(null, null, %L, gen_random_uuid())', jsonb_build_object('name', 'Wide', 'source', 'Website', 'team_id', :'t1')), 'ALL_BRANCHES_REQUIRED', 'a branch System Admin adds no dealership-wide rule');
select pg_temp.expect_error(format('select public.save_lead_routing_rule(null, null, %L, gen_random_uuid())', jsonb_build_object('name', 'Other', 'branch_id', :'b1', 'team_id', :'t3')), 'ROUTING_TEAM_NOT_AVAILABLE', 'nor sends leads to a branch they do not have');
select pg_temp.expect_error(format('select public.set_branch_default_team(%L, %L)', :'b2', :'t3'), 'BRANCH_NOT_IN_SCOPE', 'nor sets another branch''s default');
select pg_temp.expect(public.save_lead_routing_rule(null, null, jsonb_build_object('name', 'Mine', 'branch_id', :'b1', 'source', 'Justdial', 'team_id', :'t2'), gen_random_uuid()) ->> 'id' <> '', 'but adds one for the own branch');
select pg_temp.act_as(:'tc1');
select pg_temp.expect_error('select public.get_lead_routing()', 'PERMISSION_DENIED', 'a telecaller cannot open routing');

-- ------------------------------------------------------------------ leave
select pg_temp.act_as(:'ca');
select public.save_staff_leave(:'tc1', (now() at time zone 'Asia/Kolkata')::date, (now() at time zone 'Asia/Kolkata')::date + 2, 'Family', gen_random_uuid()) ->> 'id' as lv \gset
select pg_temp.expect_error(format('select public.save_staff_leave(%L, current_date, current_date + 1, null, gen_random_uuid())', :'tc1'), 'LEAVE_OVERLAPS', 'leave cannot overlap');
select pg_temp.expect(jsonb_array_length(public.get_staff_leave(:'tc1')) = 1, 'the leave is listed');
select pg_temp.expect((select bool_and(pg_temp.owner(pg_temp.ingest(:'conn', :'b1', 'Facebook', null, null)) = :'tc2') from generate_series(1, 4)), 'new leads skip the person on leave');
select phone as p1 from public.leads where assigned_user_id = :'tc1' limit 1 \gset
select pg_temp.expect(pg_temp.owner(pg_temp.ingest(:'conn', :'b1', 'Facebook', null, null, :'p1')) = :'tc2', 'even from a customer they already handle');
select pg_temp.act_as(:'ca');
select pg_temp.expect(exists (select 1 from public.get_lead_assignment_candidates(:'l2') c where c.id = :'tc1' and c.full_name like '%on leave till%'), 'the picker says who is on leave');
select pg_temp.expect(not exists (select 1 from jsonb_array_elements(public.get_user_open_work(:'tc2') -> 'receivers') r where r ->> 'id' = :'tc1'), 'handover does not offer them');
select public.save_staff_leave(:'tc2', (now() at time zone 'Asia/Kolkata')::date, (now() at time zone 'Asia/Kolkata')::date, null, gen_random_uuid()) \g /dev/null
select pg_temp.ingest(:'conn', :'b1', 'Facebook', null, null) as l6 \gset
select pg_temp.expect(pg_temp.team(:'l6') = :'t1' and pg_temp.owner(:'l6') is null, 'with everyone away the lead waits in the team queue');
select pg_temp.act_as(:'ca');
select pg_temp.expect(pg_temp.owner(public.create_lead(:'org', :'b1', :'t1', 'Walk-in', 'All away', '9876501299')) is null, 'and adding one by hand still works');
select pg_temp.expect(public.cancel_staff_leave(:'lv') ->> 'id' = :'lv', 'leave is cancelled');
select pg_temp.expect(pg_temp.owner(pg_temp.ingest(:'conn', :'b1', 'Facebook', null, null)) = :'tc1', 'and leads come back');
select pg_temp.act_as(:'ca');
select public.save_staff_leave(:'sc1', (now() at time zone 'Asia/Kolkata')::date, (now() at time zone 'Asia/Kolkata')::date, null, gen_random_uuid()) \g /dev/null
select pg_temp.as_service();
update public.leads set lifecycle_status = 'Contacted', first_contacted_at = now() where id = :'l0';
update public.leads set assigned_user_id = :'tc1' where id = :'l0';
select pg_temp.act_as(:'tc1');
select pg_temp.expect((select c.user_id from public.get_sales_handoff_candidates(:'l0') c where c.recommended) = :'sc2', 'the consultant on leave is not recommended');
select pg_temp.act_as(:'sc1');
select pg_temp.expect_error(format('select public.save_staff_leave(%L, current_date, current_date, null, gen_random_uuid())', :'sc1'), 'PERMISSION_DENIED', 'staff cannot set leave');

-- ------------------------------------------------------------------ working hours and holidays
select pg_temp.as_service();
update public.branches set working_hours = '{"monday":{"opens":"09:00","closes":"19:00"},"tuesday":{"opens":"09:00","closes":"19:00"},"wednesday":{"opens":"09:00","closes":"19:00"},"thursday":{"opens":"09:00","closes":"19:00"},"friday":{"opens":"09:00","closes":"19:00"},"saturday":{"opens":"10:00","closes":"14:00"}}' where id = :'b1';
select pg_temp.expect(app_private.add_open_minutes(:'b1', '2027-01-04 10:00+05:30', 60) = '2027-01-04 11:00+05:30', 'inside hours an hour is an hour');
select pg_temp.expect(app_private.add_open_minutes(:'b1', '2027-01-04 18:30+05:30', 60) = '2027-01-05 09:30+05:30', 'the rest carries over to the next morning');
select pg_temp.expect(app_private.add_open_minutes(:'b1', '2027-01-09 13:30+05:30', 60) = '2027-01-11 09:30+05:30', 'a closed Sunday is skipped');
select pg_temp.expect(app_private.add_open_minutes(:'b2', '2027-01-04 23:00+05:30', 60) = '2027-01-05 00:00+05:30', 'without hours every minute counts');
select pg_temp.expect_error(format($q$update public.branches set working_hours = '{"monday":{"opens":"19:00","closes":"09:00"}}' where id = %L$q$, :'b1'), 'INVALID_BRANCH_CONFIGURATION', 'closing before opening is refused');
select pg_temp.act_as(:'ca');
select public.add_branch_holiday(null, '2027-01-05', 'Founders Day') as h1 \gset
select pg_temp.expect(app_private.add_open_minutes(:'b1', '2027-01-04 18:30+05:30', 60) = '2027-01-06 09:30+05:30', 'a holiday is skipped');
select pg_temp.expect_error($q$select public.add_branch_holiday(null, '2027-01-05', 'Again')$q$, 'HOLIDAY_EXISTS', 'the same day twice is refused');
select pg_temp.act_as(:'sa1');
select pg_temp.expect_error($q$select public.add_branch_holiday(null, '2027-01-07', 'Wide')$q$, 'ALL_BRANCHES_REQUIRED', 'a branch System Admin adds none for everyone');
select pg_temp.expect_error(format('select public.remove_branch_holiday(%L)', :'h1'), 'ALL_BRANCHES_REQUIRED', 'nor removes one');
select pg_temp.expect(public.add_branch_holiday(:'b1', '2027-01-07', 'Local') is not null, 'but does for the own branch');
select pg_temp.expect_error('select public.set_sla_open_hours_only(true)', 'ALL_BRANCHES_REQUIRED', 'the switch is for the whole dealership');
select pg_temp.act_as(:'ca');
select pg_temp.expect(public.remove_branch_holiday(:'h1'), 'a holiday is removed');
select lead_sla_minutes as sla from public.organizations where id = :'org' \gset
select pg_temp.expect((select sla_due_at = created_at + make_interval(mins => :sla) from public.leads where id = :'l6'), 'off: the deadline counts every minute');
select pg_temp.expect(public.set_sla_open_hours_only(true), 'the switch is on');
select pg_temp.ingest(:'conn', :'b1', 'Facebook', null, null) as l7 \gset
select pg_temp.expect((select sla_due_at = app_private.add_open_minutes(branch_id, created_at, :sla) and sla_due_at > created_at + make_interval(mins => :sla) from public.leads where id = :'l7'), 'on: open minutes only');

-- ------------------------------------------------------------------ lists and lead sources
select pg_temp.act_as(:'tc1');
select pg_temp.expect(public.get_crm_lists() #> '{lists,LOST_REASONS,options}' ? 'Price', 'staff read the built-in reasons');
select pg_temp.expect_error($q$select public.save_crm_list('LOST_REASONS', array['Price'], 0)$q$, 'PERMISSION_DENIED', 'but cannot change them');
select pg_temp.act_as(:'sa1');
select pg_temp.expect_error($q$select public.save_crm_list('LOST_REASONS', array['Price'], 0)$q$, 'ALL_BRANCHES_REQUIRED', 'nor can a branch System Admin');
select pg_temp.act_as(:'ca');
select coalesce((public.get_crm_lists() #>> '{lists,LOST_REASONS,version}')::bigint, 0) as v \gset
select pg_temp.expect((public.save_crm_list('LOST_REASONS', array['Price', ' Bought elsewhere '], :v) -> 'options') = '["Price", "Bought elsewhere"]', 'the list is saved, trimmed');
select pg_temp.expect_error(format($q$select public.save_crm_list('LOST_REASONS', array['Price'], %s)$q$, :v), 'LIST_CHANGED', 'an old version is refused');
select pg_temp.expect_error(format($q$select public.save_crm_list('LOST_REASONS', array['Price', 'price'], %s)$q$, :v + 1), 'INVALID_LIST', 'doubles are refused');
select pg_temp.expect(public.set_lead_source_active('Facebook', false) = false, 'switching a source off is saved');
select pg_temp.expect(public.get_crm_lists() -> 'sources_off' ? 'Facebook', 'a source is switched off');
select pg_temp.expect_error($q$select public.set_lead_source_active('Manual', false)$q$, 'INVALID_LEAD_SOURCE', 'Manual cannot be');
select pg_temp.expect((select (s ->> 'from_connection_30_days')::int > 0 and s ->> 'active' = 'false' from jsonb_array_elements(public.get_lead_source_settings()) s where s ->> 'source' = 'Facebook'), 'the page shows it still receives leads');
select pg_temp.expect(pg_temp.ingest(:'conn', :'b1', 'Facebook', null, null) is not null, 'and those are still saved');
select pg_temp.act_as(:'ca');
select pg_temp.expect(public.set_lead_source_active('Facebook', true), 'switching it on is saved');
select pg_temp.expect(not (public.get_crm_lists() -> 'sources_off' ? 'Facebook'), 'and on again');

-- ------------------------------------------------------------------ custom fields on leads
select public.create_custom_field_definition('LEADS', 'cat_colour', 'Favourite colour', 'SELECT', '["Red", "Blue"]', false, gen_random_uuid()) ->> 'id' as f1 \gset
select public.create_custom_field_definition('LEADS', 'cat_km', 'Daily km', 'NUMBER', '[]', true, gen_random_uuid()) ->> 'id' as f2 \gset
select pg_temp.expect_error($q$select public.create_custom_field_definition('RTO', 'cat_x', 'Nope', 'TEXT', '[]', false, gen_random_uuid())$q$, 'INVALID_CUSTOM_FIELD_INPUT', 'a module that shows no fields is refused');
select pg_temp.as_service();
update public.leads set assigned_user_id = :'tc1' where id = :'l0';
select pg_temp.act_as(:'tc1');
select pg_temp.expect((select count(*) from jsonb_array_elements(public.get_record_custom_fields('LEAD', :'l0')) f where f ->> 'label' in ('Favourite colour', 'Daily km') and f ->> 'editable' = 'true') = 2, 'the telecaller sees both fields on the lead');
select pg_temp.expect((select f ->> 'value' from jsonb_array_elements(public.save_record_custom_fields('LEAD', :'l0', jsonb_build_object(:'f1', 'Red', :'f2', 42))) f where f ->> 'label' = 'Daily km') = '42', 'and saves them');
select pg_temp.expect_error(format('select public.save_record_custom_fields(%L, %L, %L)', 'LEAD', :'l0', jsonb_build_object(:'f1', 'Green')), 'INVALID_CUSTOM_FIELD_VALUES', 'a value outside the options is refused');
select pg_temp.expect_error(format('select public.save_record_custom_fields(%L, %L, %L)', 'LEAD', :'l0', jsonb_build_object(:'f2', null)), 'INVALID_CUSTOM_FIELD_VALUES', 'a required field cannot be emptied');
select pg_temp.expect_error(format('select public.get_record_custom_fields(%L, %L)', 'LEAD', :'l3'), 'PERMISSION_DENIED', 'not on someone else''s lead');
select id as bk from public.bookings where organization_id = :'org' and deleted_at is null limit 1 \gset
select pg_temp.act_as(:'ca');
select public.create_custom_field_definition('BOOKINGS', 'cat_plate', 'Fancy number', 'BOOLEAN', '[]', false, gen_random_uuid()) ->> 'id' as f3 \gset
select pg_temp.expect((select f ->> 'value' from jsonb_array_elements(public.save_record_custom_fields('BOOKING', :'bk', jsonb_build_object(:'f3', true))) f where f ->> 'label' = 'Fancy number') = 'true', 'bookings have their own fields');

-- ------------------------------------------------------------------ setup checklist
select public.get_setup_checklist() as setup \gset
select pg_temp.expect((select s -> 'missing' ? 'CA Test Two' and not s -> 'missing' ? 'CA Test One' from jsonb_array_elements(:'setup'::jsonb) s where s ->> 'key' = 'HOURS'), 'the checklist names the branch without hours');
select pg_temp.expect((select s -> 'missing' ? 'CAT Gamma (CA Test Two)' from jsonb_array_elements(:'setup'::jsonb) s where s ->> 'key' = 'PEOPLE'), 'and the team without people');

select pg_temp.expect(public.get_system_administrator_health_workspace() is not null, 'the Client Admin opens System Health');
select pg_temp.act_as(:'tc1');
select pg_temp.expect_error('select public.get_system_administrator_health_workspace()', 'SYSTEM_HEALTH_ACCESS_REQUIRED', 'a telecaller does not');
select pg_temp.act_as(:'ca');

-- ------------------------------------------------------------------ remove a connection
select pg_temp.as_service();
insert into public.integration_credentials (organization_id, connected_account_id, encrypted_payload, key_version, replaced_by) values (:'org', :'conn', '\x00', 1, :'ca');
insert into public.lead_api_keys (organization_id, connected_account_id, name, key_prefix, key_hash, created_by) values (:'org', :'conn', 'cat', 'catabcd1234', repeat('a', 64), :'ca');
select pg_temp.act_as(:'sa1');
select pg_temp.expect_error(format('select public.remove_integration_connection(%L, %L, gen_random_uuid())', :'conn', 'Not needed'), 'CONNECTION_NOT_FOUND', 'a branch System Admin cannot remove an all-branches connection');
select pg_temp.act_as(:'tc1');
select pg_temp.expect_error(format('select public.get_connection_removal_impact(%L)', :'conn'), 'PERMISSION_DENIED', 'nor can a telecaller');
select pg_temp.act_as(:'ca');
select pg_temp.expect((public.get_connection_removal_impact(:'conn') ->> 'leads_30_days')::int > 5 and (public.get_connection_removal_impact(:'conn') ->> 'api_keys')::int = 1, 'it says what will stop');
select pg_temp.expect_error(format('select public.remove_integration_connection(%L, %L, gen_random_uuid())', :'conn', 'no'), 'REASON_REQUIRED', 'a reason is needed');
select pg_temp.expect_error(format($q$update public.connected_accounts set status = 'DISCONNECTED' where id = %L$q$, :'conn'), 'CONNECTED_ACCOUNT_SERVER_FIELDS_IMMUTABLE', 'the status still cannot be written directly');
select gen_random_uuid() as rq \gset
select pg_temp.expect(public.remove_integration_connection(:'conn', 'Changed website', :'rq') ->> 'replayed' = 'false', 'the connection is removed');
select pg_temp.expect(public.remove_integration_connection(:'conn', 'Changed website', :'rq') ->> 'replayed' = 'true', 'a retry is safe');
select pg_temp.expect((select status = 'DISCONNECTED' and deleted_at is not null from public.connected_accounts where id = :'conn')
  and not exists (select 1 from public.integration_credentials where connected_account_id = :'conn')
  and not exists (select 1 from public.lead_api_keys where connected_account_id = :'conn' and revoked_at is null), 'its key is gone and its API keys are revoked');
select pg_temp.expect_error(format('select pg_temp.ingest(%L, %L, %L, null, null)', :'conn', :'b1', 'Website'), 'ACTIVE_CONNECTION_NOT_FOUND', 'no new leads come in');
update public.leads set email = 'later@test.invalid' where id = :'l2';
select pg_temp.expect((select email from public.leads where id = :'l2') = 'later@test.invalid', 'old leads can still be changed');
select pg_temp.as_service();
insert into public.connected_accounts (organization_id, provider_key, display_name, scope_mode, status, external_account_id, created_by)
values (:'org', 'website', 'CAT site again', 'ALL_BRANCHES', 'CONNECTED', 'cat-site', :'ca');
select pg_temp.expect(true, 'and the same account can be connected again');

rollback;
