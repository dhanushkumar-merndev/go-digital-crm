-- A dealership made today must start with everything a dealership made last year has: every role's rights, and
-- leads that reach the people who were just added. The sample dealerships hide such gaps. Rolled back.
--
--   npm run test:new-dealership:sql

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;
create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin if ok is not true then raise exception 'FAILED: %', label; end if; return 'ok  ' || label; end $$;

select set_config('request.jwt.claims', '{"role":"service_role"}', true) is not null as ignored \gset
insert into public.organizations (name, slug, status) values ('New Dealership Test', 'new-dealership-' || left(gen_random_uuid()::text, 8), 'ACTIVE') returning id as org \gset
select public.provision_default_roles(:'org') as roles \gset

create function pg_temp.rights(role_name text) returns text[] language sql as $$
  select coalesce(array_agg(p.permission_key), '{}') from public.roles r join public.role_permissions rp on rp.role_id = r.id
  join public.permissions p on p.id = rp.permission_id
  where r.role_key = role_name and r.organization_id = (select id from public.organizations where name = 'New Dealership Test')
$$;

-- ------------------------------------------------------------------ rights
select pg_temp.expect(:roles = 26, 'a new dealership gets its 26 roles');
select pg_temp.expect(bool_and('approval.decide' = any(pg_temp.rights(k))), 'everyone who answers discounts may answer them')
from unnest(array['team_manager', 'showroom_manager', 'gm_sales', 'client_admin', 'system_administrator', 'business_owner']) k;
select pg_temp.expect(pg_temp.rights('sales_consultant') @> array['task.create', 'customer.drip.view', 'customer.drip.manage'],
  'a consultant adds tasks and starts message sequences');
select pg_temp.expect(not 'approval.decide' = any(pg_temp.rights('sales_consultant')), 'a consultant does not approve discounts');
select pg_temp.expect(bool_and(pg_temp.rights(k) @> array['customer.drip.view', 'customer.drip.manage']), 'managers start message sequences')
from unnest(array['team_manager', 'showroom_manager', 'gm_sales']) k;
select pg_temp.expect(bool_and(pg_temp.rights(k || '_manager') @> pg_temp.rights(k || '_executive')), 'every department manager can do what their executive can')
from unnest(array['inventory', 'accessories', 'finance', 'insurance', 'rto', 'exchange', 'delivery', 'customer_relationship', 'digital_marketing']) k;
select pg_temp.expect(not exists (select 1 from public.roles r join public.permissions p on p.permission_key = any(app_private.late_default_permissions(r.role_key))
  where r.system_role and r.organization_id is not null and not exists (select 1 from public.role_permissions rp where rp.role_id = r.id and rp.permission_id = p.id)
    and not exists (select 1 from public.role_permission_overrides o where o.role_id = r.id and o.permission_id = p.id and o.change = 'REVOKED')),
  'the dealerships that already exist have them too');

-- ------------------------------------------------------------------ new people and their leads
insert into public.branches (organization_id, name, code) values (:'org', 'First Showroom', 'NEW1') returning id as branch \gset
insert into public.teams (organization_id, branch_id, name) values (:'org', :'branch', 'First Team') returning id as team \gset
create function pg_temp.person(org uuid, role_name text, team uuid, joined boolean) returns uuid language plpgsql as $$
declare uid uuid := gen_random_uuid();
begin
  insert into auth.users (id, email, email_confirmed_at, invited_at) values (uid, uid || '@example.invalid', case when joined then now() end, now());
  insert into public.profiles (id, organization_id, full_name, email) values (uid, org, role_name, uid || '@example.invalid')
  on conflict (id) do update set organization_id = excluded.organization_id, full_name = excluded.full_name, active = true;
  insert into public.user_role_assignments (organization_id, user_id, role_id, data_scope, active)
  select org, uid, r.id, 'OWN_RECORDS', true from public.roles r where r.organization_id = org and r.role_key = role_name;
  perform app_private.apply_tenant_user_entitlements(org, uid, uid, role_name, 'OWN_RECORDS', null, '{}', array[team], true);
  return uid;
end $$;
select pg_temp.person(:'org', 'telecaller_bdc', :'team', true) as tc \gset
select pg_temp.person(:'org', 'sales_consultant', :'team', true) as sc \gset
select pg_temp.person(:'org', 'telecaller_bdc', :'team', false) as invited \gset
select pg_temp.expect((select eligible_for_fresh_leads and not eligible_for_qualified_leads from public.team_members where user_id = :'tc'), 'a new telecaller gets new leads');
select pg_temp.expect((select eligible_for_qualified_leads and not eligible_for_fresh_leads from public.team_members where user_id = :'sc'), 'a new consultant gets the leads sent to Sales');
select pg_temp.expect(app_private.is_on_leave(:'invited') and not app_private.is_on_leave(:'tc'), 'someone who has not joined yet is skipped');

create function pg_temp.lead_for(org uuid, branch uuid, team uuid, tail text) returns uuid language plpgsql as $$
declare made uuid;
begin
  select l into made from public.create_lead(org, branch, team, 'Manual', 'New Customer', '+9190000123' || tail, null, null, null, null) l;
  return (select assigned_user_id from public.leads where id = made);
end $$;
insert into auth.sessions (id, user_id, aal, created_at, updated_at) values ('00000000-0000-4000-8000-0000000ada01', :'tc', 'aal2', now(), now());
select set_config('request.jwt.claims', json_build_object('sub', :'tc', 'role', 'authenticated', 'aal', 'aal2', 'session_id', '00000000-0000-4000-8000-0000000ada01')::text, true) is not null as ignored \gset
select pg_temp.expect(pg_temp.lead_for(:'org', :'branch', :'team', '01') = :'tc' and pg_temp.lead_for(:'org', :'branch', :'team', '02') = :'tc',
  'the first leads of the dealership reach the telecaller who joined');
update auth.users set email_confirmed_at = now() where id = :'invited';
select pg_temp.expect(:'invited' in (pg_temp.lead_for(:'org', :'branch', :'team', '03'), pg_temp.lead_for(:'org', :'branch', :'team', '04')),
  'once the invite is accepted, that person gets leads by turn');

-- A switch someone turned off stays off when the person is saved again; a new job brings its own leads.
select set_config('request.jwt.claims', '{"role":"service_role"}', true) is not null as ignored \gset
update public.team_members set eligible_for_fresh_leads = false where user_id = :'tc';
select app_private.apply_tenant_user_entitlements(:'org', :'tc', :'tc', 'telecaller_bdc', 'OWN_RECORDS', null, '{}', array[:'team'::uuid], true) is null as ignored \gset
select pg_temp.expect((select not eligible_for_fresh_leads from public.team_members where user_id = :'tc'), 'saving a person again keeps the switch the manager chose');
update public.user_role_assignments a set role_id = (select id from public.roles where organization_id = :'org' and role_key = 'sales_consultant') where a.user_id = :'tc';
select app_private.apply_tenant_user_entitlements(:'org', :'tc', :'tc', 'sales_consultant', 'OWN_RECORDS', null, '{}', array[:'team'::uuid], true) is null as ignored \gset
select pg_temp.expect((select eligible_for_qualified_leads from public.team_members where user_id = :'tc'), 'a telecaller who becomes a consultant gets Sales leads');
rollback;
