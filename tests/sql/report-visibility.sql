-- Who sees and downloads a made report: its maker, and people above the maker who may make that report. Rolled back.
begin;
set local statement_timeout = '60s';
create function pg_temp.expect(ok boolean, what text) returns text language plpgsql as $$ begin if ok is not true then raise exception 'FAILED: %', what; end if; return 'ok  ' || what; end $$;
create function pg_temp.act_as(person uuid) returns void language plpgsql as $$
declare session uuid := gen_random_uuid();
begin
  if person is null then perform set_config('request.jwt.claims', '{"role":"service_role"}', true); return; end if;
  insert into auth.sessions (id, user_id, created_at, updated_at, aal) values (session, person, now(), now(), 'aal2'::auth.aal_level);
  perform set_config('request.jwt.claims', json_build_object('sub', person, 'role', 'authenticated', 'aal', 'aal2', 'session_id', session)::text, true);
end $$;
create function pg_temp.error_of(statement text) returns text language plpgsql as $$ begin execute statement; return 'no error'; exception when others then return sqlerrm; end $$;
create function pg_temp.user_with(org uuid, role_name text) returns uuid language sql as $$ select a.user_id from public.user_role_assignments a join public.roles r on r.id = a.role_id join public.profiles p on p.id = a.user_id and p.active
  where a.organization_id = org and a.active and r.role_key = role_name order by (a.data_scope::text in ('ALL_BRANCHES', 'ORGANIZATION')) desc, a.user_id limit 1 $$;
\t on
\pset format unaligned
select id as org from public.organizations where name like 'Go Digital Demo Motors%' limit 1 \gset
select pg_temp.user_with(:'org', 'business_owner') as owner, pg_temp.user_with(:'org', 'client_admin') as admin \gset
create temp table people as select distinct on (r.role_key) r.role_key as role, a.user_id as person, (select b.branch_id from public.user_branch_access b where b.user_id = a.user_id limit 1) as branch
  from public.user_role_assignments a join public.roles r on r.id = a.role_id join public.profiles p on p.id = a.user_id and p.active and p.email like '%@demo.go-digital.invalid'
  where a.organization_id = :'org' and a.active order by r.role_key, p.created_at;
grant select on people to public;
-- One finished report per kind, made by the manager of the desk in the executive's showroom.
create temp table made (kind text, maker text, reader text, secret boolean, id uuid default gen_random_uuid());
insert into made (kind, maker, reader, secret) values
  ('DELIVERY_OVERRIDES', 'delivery_manager', 'delivery_executive', true), ('RTO_COLLECTED_VS_PAID', 'rto_manager', 'rto_executive', true),
  ('INSURANCE_PAYOUT', 'insurance_manager', 'insurance_executive', true), ('FINANCE_PAYOUT', 'finance_manager', 'finance_executive', true),
  ('EXCHANGE_APPROVALS', 'exchange_manager', 'exchange_executive', true), ('CARE_TEAM', 'customer_relationship_manager', 'customer_relationship_executive', true),
  ('ACCESSORY_TEAM', 'accessories_manager', 'accessories_executive', true), ('MKT_APPROVALS', 'digital_marketing_manager', 'digital_marketing_executive', true),
  ('DELIVERY_PENDING', 'delivery_executive', 'delivery_manager', false), ('SALES', 'showroom_manager', 'team_manager', false), ('LEADS', 'team_manager', 'showroom_manager', false);
insert into public.object_files (id, organization_id, resource_type, resource_id, bucket, object_key, mime_type, size_bytes, checksum, uploaded_by)
  select m.id, :'org', 'report_export', m.id, 'test', 'test/' || m.id, 'text/csv', 1, 'test', w.person from made m join people w on w.role = m.maker;
insert into public.report_exports (id, organization_id, branch_id, report_key, requested_by, request_id, status, object_file_id, file_format, expires_at, completed_at)
select m.id, :'org', coalesce((select b.branch_id from public.user_branch_access b join public.user_branch_access c on c.branch_id = b.branch_id and c.user_id = r.person where b.user_id = w.person limit 1), r.branch, w.branch), m.kind, w.person, gen_random_uuid(), 'READY', m.id, 'CSV', now() + interval '1 day', now()
from made m join people w on w.role = m.maker join people r on r.role = m.reader;
create function pg_temp.sees(who text, report uuid) returns boolean language plpgsql as $$
declare listed boolean; opened boolean; direct boolean;
begin
  perform pg_temp.act_as((select person from people where role = who));
  listed := exists (select 1 from jsonb_array_elements(public.get_report_exports_page('', 1, 100) -> 'records') r where (r ->> 'id')::uuid = report);
  opened := public.authorize_report_export_download(report);
  set local role authenticated;
  direct := exists (select 1 from public.report_exports where id = report);
  reset role;
  if listed is distinct from opened or opened is distinct from direct then raise exception 'FAILED: list %, download % and table % differ for %', listed, opened, direct, who; end if;
  return listed;
end $$;
select pg_temp.expect((select count(*) from made m join public.report_exports e using (id)) = 11, 'eleven reports are ready');
select pg_temp.expect(pg_temp.sees(maker, id), 'the maker has their own ' || kind) from made;
select pg_temp.expect(not pg_temp.sees(reader, id), reader || ' does not see ' || kind) from made where secret;
select pg_temp.expect(pg_temp.sees('delivery_manager', id), 'a manager sees what their executive made') from made where kind = 'DELIVERY_PENDING';
select pg_temp.expect(not pg_temp.sees('team_manager', id), 'a Team Manager does not see the Sales Manager''s showroom report') from made where kind = 'SALES';
select pg_temp.expect(pg_temp.sees('showroom_manager', id), 'the Sales Manager sees the Team Manager''s report') from made where kind = 'LEADS';
select pg_temp.expect(not pg_temp.sees('finance_executive', id), 'another desk sees nothing of Delivery') from made where kind in ('DELIVERY_OVERRIDES', 'DELIVERY_PENDING');
select pg_temp.expect(pg_temp.sees('client_admin', id), 'the Client Admin sees ' || kind) from made where kind in ('FINANCE_PAYOUT', 'DELIVERY_OVERRIDES', 'LEADS');

-- The manager leaves: the report does not open up to the desk.
update public.user_role_assignments set active = false where user_id = (select person from people where role = 'delivery_manager');
select pg_temp.expect(not pg_temp.sees('delivery_executive', id), 'and still not after the manager has left') from made where kind = 'DELIVERY_OVERRIDES';

-- Making one asks the same question.
select pg_temp.act_as(person) from people where role = 'rto_executive';
select pg_temp.expect(pg_temp.error_of('select public.request_report_export(''RTO_COLLECTED_VS_PAID'')') = 'REPORT_EXPORT_PERMISSION_REQUIRED', 'an executive cannot make a manager''s report');
select pg_temp.expect(pg_temp.error_of('select public.request_report_export(''RTO_PENDING'')') = 'no error', 'and can still make their own');

-- A GM of two showrooms may choose "All my branches": the report holds those two and nothing else.
select w.person as gm, array(select b.id from public.branches b where b.organization_id = :'org' and b.active and b.deleted_at is null
  order by (select count(*) from public.leads l where l.branch_id = b.id) desc, b.id limit 2) as two from people w where w.role = 'gm_sales' \gset
select pg_temp.act_as(null);
update public.user_role_assignments set data_scope = 'SELECTED_BRANCHES', scope_branch_id = null, selected_branch_ids = :'two'::uuid[] where user_id = :'gm' and active;
delete from public.user_branch_access where user_id = :'gm';
insert into public.user_branch_access (organization_id, user_id, branch_id, granted_by, active) select :'org', :'gm', b, :'gm', true from unnest(:'two'::uuid[]) b;
select pg_temp.act_as(:'gm');
select pg_temp.expect(pg_temp.error_of('select public.request_report_export(''LEADS'')') = 'no error', 'a GM of two showrooms makes a report for both');
select pg_temp.expect((select count(*) from public.report_exports e where e.requested_by = :'gm' and e.report_key = 'LEADS' and e.branch_id is null) > 0, 'it is saved as all of their showrooms');
create function pg_temp.leads_of(person uuid, key text) returns bigint language plpgsql as $$
declare made uuid := (select id from public.report_exports where requested_by = person and report_key = key order by created_at desc limit 1); total bigint;
begin
  perform pg_temp.act_as(null);
  select sum((r ->> 'lead_count')::bigint) into total from jsonb_array_elements(public.get_report_export_payload(made) -> 'rows') r;
  return total;
end $$;
select pg_temp.expect(pg_temp.leads_of(:'gm', 'LEADS') = (select count(*) from public.leads where organization_id = :'org' and deleted_at is null and branch_id = any(:'two'::uuid[])),
  'with the leads of those two showrooms only');
rollback;
