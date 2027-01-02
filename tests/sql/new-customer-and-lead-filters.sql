-- The consultant's bell for a new customer, and the showroom / team / owner filters on the managers' lead lists.
-- A made-up dealership with two showrooms; everything is rolled back.
--
--   npm run test:lead-people:sql

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;
create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin if ok is not true then raise exception 'FAILED: %', label; end if; return 'ok  ' || label; end $$;
create function pg_temp.sign_in(person uuid) returns void language plpgsql as $$
declare session uuid := gen_random_uuid();
begin
  insert into auth.sessions (id, user_id, aal, created_at, updated_at) values (session, person, 'aal2', now(), now());
  perform set_config('request.jwt.claims', jsonb_build_object('sub', person, 'role', 'authenticated', 'aal', 'aal2', 'session_id', session)::text, true);
end $$;

select set_config('request.jwt.claims', '{"role":"service_role"}', true) is not null as ignored \gset
insert into public.organizations (name, slug, status) values ('Lead People Test', 'lead-people-' || left(gen_random_uuid()::text, 8), 'ACTIVE') returning id as org \gset
select public.provision_default_roles(:'org') as roles \gset
insert into public.branches (organization_id, name, code) values (:'org', 'North Showroom', 'LPN') returning id as north \gset
insert into public.branches (organization_id, name, code) values (:'org', 'South Showroom', 'LPS') returning id as south \gset
insert into public.teams (organization_id, branch_id, name) values (:'org', :'north', 'North A') returning id as team_a \gset
insert into public.teams (organization_id, branch_id, name) values (:'org', :'north', 'North B') returning id as team_b \gset
insert into public.teams (organization_id, branch_id, name) values (:'org', :'south', 'South A') returning id as team_s \gset

create function pg_temp.person(org uuid, role_name text, full_name text, scope public.data_scope, branches uuid[], teams uuid[]) returns uuid language plpgsql as $$
declare uid uuid := gen_random_uuid(); branch uuid := case when scope = 'ONE_BRANCH' then branches[1] end;
begin
  insert into auth.users (id, email, email_confirmed_at, invited_at) values (uid, uid || '@example.invalid', now(), now());
  insert into public.profiles (id, organization_id, full_name, email) values (uid, org, full_name, uid || '@example.invalid')
  on conflict (id) do update set organization_id = excluded.organization_id, full_name = excluded.full_name, active = true;
  insert into public.user_role_assignments (organization_id, user_id, role_id, data_scope, scope_branch_id, selected_branch_ids, active)
  select org, uid, r.id, scope, branch, case when scope = 'SELECTED_BRANCHES' then branches else '{}' end, true
  from public.roles r where r.organization_id = org and r.role_key = role_name;
  perform app_private.apply_tenant_user_entitlements(org, uid, uid, role_name, scope, branch,
    case when scope = 'SELECTED_BRANCHES' then branches else '{}' end, teams, true);
  return uid;
end $$;
select pg_temp.person(:'org', 'telecaller_bdc', 'Priya Caller', 'OWN_RECORDS', '{}', array[:'team_a'::uuid]) as tc \gset
select pg_temp.person(:'org', 'sales_consultant', 'Kiran Seller', 'OWN_RECORDS', '{}', array[:'team_a'::uuid]) as sc \gset
select pg_temp.person(:'org', 'sales_consultant', 'Meera Seller', 'OWN_RECORDS', '{}', array[:'team_a'::uuid]) as sc2 \gset
select pg_temp.person(:'org', 'sales_consultant', 'Gone Seller', 'OWN_RECORDS', '{}', array[:'team_b'::uuid]) as gone \gset
select pg_temp.person(:'org', 'sales_consultant', 'South Seller', 'OWN_RECORDS', '{}', array[:'team_s'::uuid]) as sc_s \gset
select pg_temp.person(:'org', 'team_manager', 'Team Boss', 'OWN_TEAM', '{}', array[:'team_a'::uuid]) as tm \gset
select pg_temp.person(:'org', 'showroom_manager', 'North Boss', 'ONE_BRANCH', array[:'north'::uuid], '{}') as sm \gset
select pg_temp.person(:'org', 'gm_sales', 'General Boss', 'ALL_BRANCHES', '{}', '{}') as gm \gset

create function pg_temp.lead(org uuid, branch uuid, team uuid, owner uuid, who text, tail text, model text) returns uuid language plpgsql as $$
declare made uuid; customer uuid;
begin
  insert into public.customers (organization_id, full_name, primary_phone, normalized_phone)
  values (org, who, '+9190000' || tail, '+9190000' || tail) returning id into customer;
  insert into public.leads (organization_id, branch_id, team_id, customer_id, source, customer_name, phone, normalized_phone, interested_model, assigned_user_id, lifecycle_status, first_contacted_at)
  values (org, branch, team, customer, 'Manual', who, '+9190000' || tail, '+9190000' || tail, model, owner, 'Contacted', now()) returning id into made;
  return made;
end $$;
select pg_temp.lead(:'org', :'north', :'team_a', :'tc', 'Rahul Sharma', '10001', 'Harrier') as rahul \gset
select pg_temp.lead(:'org', :'north', :'team_a', :'tc', 'Anita Rao', '10002', null) as anita \gset
select pg_temp.lead(:'org', :'north', :'team_a', null, 'Nobody Yet', '10003', 'Nexon') as nobody \gset
select pg_temp.lead(:'org', :'north', :'team_b', :'gone', 'Left Behind', '10004', 'Nexon') as behind \gset
select pg_temp.lead(:'org', :'south', :'team_s', :'sc_s', 'South Customer', '10005', 'Punch') as south_lead \gset

-- ------------------------------------------------------------------ the bell
create function pg_temp.bells(person uuid) returns bigint language sql as $$
  select count(*) from public.notifications n where n.user_id = person and n.event_type = 'lead.sent_to_you' $$;
select pg_temp.sign_in(:'tc');
select public.transfer_lead_to_sales(:'rahul', :'sc', 'Wants a test drive on Sunday') is not null as sent \gset
select pg_temp.expect(pg_temp.bells(:'sc') = 1, 'the consultant gets one bell when a telecaller sends a customer');
select pg_temp.expect((select title = 'New customer: Rahul Sharma' and resource_type = 'lead' and resource_id = :'rahul'
    and body = 'Priya Caller sent this customer to you. Interested in Harrier. Note: Wants a test drive on Sunday'
  from public.notifications where user_id = :'sc' and event_type = 'lead.sent_to_you'), 'it says who sent it, the car and the note, and opens the lead');
select pg_temp.expect(pg_temp.bells(:'tc') = 0 and pg_temp.bells(:'sc2') = 0, 'nobody else is told');
select public.reassign_sales_handoff(:'rahul', :'sc2', 'Customer asked for Meera') is not null as moved \gset
select pg_temp.expect(pg_temp.bells(:'sc2') = 1 and pg_temp.bells(:'sc') = 1, 'the next consultant is told when it moves');
select public.transfer_lead_to_sales(:'anita', null, 'Ready to visit') is not null as sent \gset
select pg_temp.expect(pg_temp.bells(:'sc') + pg_temp.bells(:'sc2') = 3, 'also when the CRM chooses the consultant');
select pg_temp.expect((select body not like '%Interested in%' from public.notifications where resource_id = :'anita'), 'no car is said when none is known');
select pg_temp.sign_in(:'sm');
select public.assign_lead(:'rahul', :'sc', 'QUALIFIED', 'Assigned by Sales Manager from assignment queue.') is not null as given \gset
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'sc' and resource_id = :'rahul' and body = 'North Boss sent this customer to you. Interested in Harrier.'),
  'a manager giving the lead tells them too, without the page''s own sentence');
select pg_temp.bells(:'sc2') as before \gset
select app_private.hand_over_lead(:'org', :'rahul', :'sc', :'sc2', 'QUALIFIED', 'Left the company') is null as ignored \gset
select pg_temp.expect((select assigned_user_id = :'sc2' from public.leads where id = :'rahul') and pg_temp.bells(:'sc2') = :before,
  'moving a leaver''s work does not send one bell per lead');
select app_private.hand_over_lead(:'org', :'rahul', :'sc2', :'sc', 'QUALIFIED', 'Back again') is null as ignored \gset

-- ------------------------------------------------------------------ the filters
select set_config('request.jwt.claims', '{"role":"service_role"}', true) is not null as ignored \gset
update public.profiles set active = false where id = :'gone';
create function pg_temp.names(branch uuid default null, team uuid default null, owner uuid default null, nobody boolean default false) returns text language sql as $$
  select coalesce(string_agg(r->>'customer_name', ', ' order by r->>'customer_name'), '') from jsonb_array_elements(
    public.get_lead_workspace_page_v2(target_branch_id => branch, target_team_id => team, target_owner_id => owner, target_unassigned => nobody, target_include_kpis => false)->'records') r $$;
create function pg_temp.cards(branch uuid default null, team uuid default null, owner uuid default null, nobody boolean default false) returns text language sql as $$
  select (p->>'total') || '/' || (p->'kpis'->>'total') from public.get_lead_workspace_page_v2(target_branch_id => branch, target_team_id => team, target_owner_id => owner, target_unassigned => nobody) p $$;

select pg_temp.sign_in(:'gm');
select pg_temp.expect(pg_temp.names() = 'Anita Rao, Left Behind, Nobody Yet, Rahul Sharma, South Customer', 'without a filter the GM sees every lead');
select pg_temp.expect(pg_temp.names(branch => :'south') = 'South Customer' and pg_temp.cards(branch => :'south') = '1/1', 'one showroom: the list, the count and the cards');
select pg_temp.expect(pg_temp.names(team => :'team_b') = 'Left Behind' and pg_temp.cards(team => :'team_b') = '1/1', 'one team');
select pg_temp.expect(pg_temp.names(owner => :'sc') like '%Rahul Sharma%' and pg_temp.names(owner => :'sc') not like '%South%', 'one person');
select pg_temp.expect(pg_temp.names(nobody => true) = 'Nobody Yet' and pg_temp.cards(nobody => true) = '1/1', 'the leads nobody has');
select pg_temp.expect(pg_temp.names(branch => :'south', owner => :'sc') = '', 'filters are added together');
select pg_temp.expect(public.get_lead_filter_people()->'branches' @> jsonb_build_array(jsonb_build_object('name', 'South Showroom')), 'the GM can pick both showrooms');
select pg_temp.expect((select (p->>'active')::boolean = false from jsonb_array_elements(public.get_lead_filter_people()->'people') p where p->>'name' = 'Gone Seller'),
  'somebody who left is listed while leads are in their name');

select pg_temp.sign_in(:'sm');
select pg_temp.expect(pg_temp.names() = 'Anita Rao, Left Behind, Nobody Yet, Rahul Sharma', 'a Sales Manager sees their showroom');
select pg_temp.expect(pg_temp.names(branch => :'south') = '' and pg_temp.names(team => :'team_s') = '' and pg_temp.names(owner => :'sc_s') = '',
  'asking for another showroom, team or person gives nothing');
select pg_temp.expect(public.get_lead_filter_people()::text not like '%South%', 'and the other showroom is not offered');
select pg_temp.expect(jsonb_array_length(public.get_lead_filter_people()->'teams') = 2, 'both teams of the showroom are offered');

select pg_temp.sign_in(:'tm');
select pg_temp.expect(pg_temp.names(team => :'team_b') = '' and public.get_lead_filter_people()::text not like '%North B%', 'a Team Manager stays in their team');
select pg_temp.expect((select string_agg(p->>'name', ', ' order by p->>'name') = 'Kiran Seller, Meera Seller, Priya Caller'
  from jsonb_array_elements(public.get_lead_filter_people()->'people') p), 'and picks from their own people');
select pg_temp.sign_in(:'sc');
select pg_temp.expect(public.get_lead_filter_people() = '{"teams": [], "people": [], "branches": []}', 'a consultant has nobody to pick');
rollback;
