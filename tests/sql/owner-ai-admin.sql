-- Business Owner AI answers, Security, Credits used and report preview. Everything is rolled back.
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
select pg_temp.user_with(:'org', 'business_owner') as owner, pg_temp.user_with(:'org', 'gm_sales') as gm, pg_temp.user_with(:'org', 'client_admin') as admin, pg_temp.user_with(:'org', 'telecaller_bdc') as telecaller \gset
select id as branch from public.branches where organization_id = :'org' and deleted_at is null order by code limit 1 \gset
select current_date - 27 as from_day, current_date as to_day \gset

-- AI: only the owner, only checked questions, only figures and no customer.
select pg_temp.act_as(:'admin');
select pg_temp.expect(pg_temp.error_of(format('select public.begin_owner_ai(''SUMMARY'', null, %L, %L, null)', :'from_day', :'to_day')) = 'BUSINESS_OWNER_ONLY', 'only the owner asks the AI');
select pg_temp.expect(pg_temp.error_of('select public.get_owner_ai_answers(''SUMMARY'')') = 'BUSINESS_OWNER_ONLY', 'and only the owner reads the answers');
select pg_temp.act_as(:'owner');
select pg_temp.expect(pg_temp.error_of(format('select public.begin_owner_ai(''QUESTION'', ''hi'', %L, %L, null)', :'from_day', :'to_day')) = 'INVALID_OWNER_QUESTION', 'a two letter question is refused');
select pg_temp.expect(pg_temp.error_of(format('select public.begin_owner_ai(''SUMMARY'', null, %L, %L, %L)', :'from_day', :'to_day', gen_random_uuid())) <> 'no error', 'another dealership''s showroom is refused');
create temp table facts as select public.begin_owner_ai('SUMMARY', null, :'from_day', :'to_day', null) ->> 'facts' as f;
create temp table o as select public.get_owner_overview(:'from_day', :'to_day') as j;
select pg_temp.expect(f like '%New leads ' || (j #>> '{totals,current,leads}') || '%', 'the AI is told the leads the pages show') from facts, o;
select pg_temp.expect(f !~ '[6-9][0-9]{9}' and f !~ '@', 'no phone number or email goes to the AI') from facts;
select pg_temp.expect(f like '%Only the showroom%', 'one showroom gives one showroom''s facts') from (select public.begin_owner_ai('SUMMARY', null, :'from_day', :'to_day', :'branch') ->> 'facts' as f) x;
select pg_temp.expect((regexp_match(f, 'Nexon by showroom: .*? ([0-9]+) lost'))[1]::int > 0, 'lost leads by model are counted') from (select public.begin_owner_ai('SUMMARY', null, '2026-07-01', '2026-11-30', null) ->> 'facts' as f) x;
select pg_temp.expect(pg_temp.error_of(format('select public.save_owner_ai_answer(%L, %L, ''SUMMARY'', null, ''{}'', %L, %L, null)', :'org', :'owner', :'from_day', :'to_day')) = 'SERVICE_ROLE_REQUIRED', 'nobody writes an answer by hand');
select pg_temp.act_as(null);
select count(public.save_owner_ai_answer(:'org', :'owner', 'QUESTION', 'Where is my money?', '{"text":"x","page":"money"}', :'from_day', :'to_day', null)) from generate_series(1, 30);
select pg_temp.act_as(:'owner');
select pg_temp.expect(pg_temp.error_of(format('select public.begin_owner_ai(''SUMMARY'', null, %L, %L, null)', :'from_day', :'to_day')) = 'TOO_MANY_AI_REQUESTS', '30 an hour is the limit');
select pg_temp.expect(jsonb_array_length(public.get_owner_ai_answers('QUESTION') -> 'rows') = 10, 'answers come ten at a time');

-- Credits used: a refund is taken off, an expiry is not use.
create temp table before as select (public.get_owner_ai_business_summary(7) #>> '{kpis,credits_used}')::numeric as owner_used, (public.get_tenant_ai_usage(7) #>> '{kpis,credits_used}')::numeric as admin_used;
insert into public.credit_ledger (organization_id, ledger_kind, transaction_type, amount, feature, reference_id, reason) values
  (:'org', 'AI', 'CONSUMPTION', -5, 'business_summary', 'test:1', 'test'), (:'org', 'AI', 'REVERSAL', 2, 'BUSINESS_SUMMARY', 'test:2', 'test'), (:'org', 'AI', 'REVERSAL', -40, 'credit_expiry', 'test:3', 'test');
select pg_temp.expect((public.get_owner_ai_business_summary(7) #>> '{kpis,credits_used}')::numeric = owner_used + 3 and (public.get_tenant_ai_usage(7) #>> '{kpis,credits_used}')::numeric = admin_used + 3, '5 used, 2 given back, 40 expired is 3 used') from before;
select pg_temp.expect((select count(*) from jsonb_array_elements(public.get_owner_ai_business_summary(7) -> 'feature_usage') r where upper(r ->> 'name') = 'BUSINESS_SUMMARY') = 1, 'one feature is one slice');

-- Security.
select pg_temp.expect((s ->> 'people')::int = (select count(*) from public.profiles where organization_id = :'org' and active and deleted_at is null) and jsonb_array_length(s -> 'failures') = 14, 'everyone with a login is counted') from (select public.get_owner_security() as s) x;
insert into auth.login_lockouts (kind, subject, locked_until) select 'mfa', :'gm', now() + interval '10 minutes';
select pg_temp.expect(public.get_owner_security() -> 'locked' ? (select full_name from public.profiles where id = :'gm'), 'a locked person is named');
select pg_temp.act_as(:'gm');
select pg_temp.expect(pg_temp.error_of('select public.get_owner_security()') = 'BUSINESS_OWNER_ONLY', 'only the owner sees it');

-- Reports: the period counts, and a preview leaves nothing behind.
select pg_temp.act_as(:'owner');
create temp table files as select count(*) as n from public.report_exports;
select pg_temp.expect((select sum((r ->> 'lead_count')::int) from jsonb_array_elements(public.preview_report('LEADS', null, :'to_day', :'to_day') -> 'rows') r) is not distinct from
  (select nullif(count(*), 0) from public.leads where organization_id = :'org' and deleted_at is null and (created_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date), 'the Leads report follows the period');
select pg_temp.expect(public.preview_report('SALES', null, '2020-01-01', '2020-01-31') = '{"rows": [], "total": 0, "columns": []}', 'an empty period is empty');
select pg_temp.expect(public.preview_report('LEADS') -> 'columns' = '["source", "lifecycle_status", "lead_count"]', 'a report gives its columns in a sensible order');
select pg_temp.expect((select count(*) from public.report_exports) = n and auth.uid() = :'owner', 'no file is made and the person stays the same') from files;
select pg_temp.expect(pg_temp.error_of('select public.preview_report(''FINANCE_PAYOUT'')') = 'REPORT_EXPORT_PERMISSION_REQUIRED', 'a report they may not make cannot be previewed');
select pg_temp.expect(pg_temp.error_of('select public.get_report_export_payload(gen_random_uuid())') = 'SERVICE_ROLE_REQUIRED', 'the preview does not open the door behind it');
rollback;
