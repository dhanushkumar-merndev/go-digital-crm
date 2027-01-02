-- Plans and the module switch (202612280010, 202612280011). Rolled back; nothing stays.
\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;
create temp table check_results (n serial, what text, ok boolean);
grant all on check_results to public; grant all on sequence check_results_n_seq to public;
create function pg_temp.be(who uuid) returns void language plpgsql as $$
declare session uuid := gen_random_uuid();
begin
  if who is null then perform set_config('request.jwt.claims', '{"role":"service_role"}', true); return; end if;
  insert into auth.sessions (id, user_id, created_at, updated_at, aal) values (session, who, now(), now(), 'aal2'::auth.aal_level);
  perform set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated', 'aal', 'aal2', 'session_id', session)::text, true);
end $$;
create function pg_temp.code(q text) returns text language plpgsql as $$ begin execute q; return 'OK'; exception when others then return sqlerrm; end $$;
create function pg_temp.t(what text, ok boolean) returns void language sql as $$ insert into check_results(what, ok) values ($1, coalesce($2, false)) $$;
create function pg_temp.person(org uuid, r text) returns uuid language sql as $$
  select a.user_id from public.user_role_assignments a join public.roles r on r.id = a.role_id join public.profiles p on p.id = a.user_id and p.active and p.deleted_at is null
  where a.organization_id is not distinct from org and a.active and r.role_key = $2 order by a.user_id limit 1 $$;
select set_config('t.org', (select id::text from public.organizations where name = 'Go Digital Demo Motors (Test Only)'), true);
create function pg_temp.org() returns uuid language sql as $$ select current_setting('t.org')::uuid $$;

-- A plan with tight limits
insert into public.subscription_plans (id, name, max_users, max_branches, storage_limit_gb, monthly_credit_allowance, integration_limit, report_limit)
values ('11111111-1111-4111-8111-111111111111', 'SQL test plan', 3, 1, 1, 700, 1, 1);
update public.organizations set plan_id = '11111111-1111-4111-8111-111111111111', max_branches = null where id = pg_temp.org();

-- Monthly Credits: once
select pg_temp.be(null);
create temp table before_balance as select balance from public.credit_balances where organization_id = pg_temp.org() and ledger_kind = 'AI';
delete from public.plan_credit_grants where organization_id = pg_temp.org();
select public.grant_monthly_plan_credits(); select public.grant_monthly_plan_credits();
select pg_temp.t('monthly Credits are added once', (select balance from public.credit_balances where organization_id = pg_temp.org() and ledger_kind = 'AI') = (select balance + 700 from before_balance));
update public.plan_credit_grants set period = period - 31 where organization_id = pg_temp.org();
select pg_temp.t('no second grant even if the marker is lost', (select public.grant_monthly_plan_credits()) is not null
  and (select balance from public.credit_balances where organization_id = pg_temp.org() and ledger_kind = 'AI') = (select balance + 700 from before_balance));
select pg_temp.be(pg_temp.person(pg_temp.org(), 'client_admin'));
select pg_temp.t('a dealership cannot grant itself Credits', pg_temp.code('select public.grant_monthly_plan_credits()') = 'SERVICE_ROLE_REQUIRED');

-- Limits
select pg_temp.be(null);
select pg_temp.t('no new branch above the plan', pg_temp.code(format('insert into public.branches (organization_id, name, code) values (%L, ''Over'', ''OVR9'')', pg_temp.org())) = 'BRANCH_LIMIT_REACHED');
select pg_temp.t('no new user above the plan', pg_temp.code(format('select app_private.assert_role_seats(%L, %L, null)', pg_temp.org(), pg_temp.person(pg_temp.org(), 'telecaller_bdc'))) in ('ROLE_SEAT_LIMIT_REACHED'));
select pg_temp.t('no new connection above the plan', pg_temp.code(format('insert into public.connected_accounts (organization_id, provider_key, display_name, scope_mode, auth_type, created_by) values (%L, ''gmail'', ''Over'', ''ALL_BRANCHES'', ''API_KEY'', %L)', pg_temp.org(), pg_temp.person(pg_temp.org(), 'client_admin'))) like '%PLAN_CONNECTION_LIMIT%');
select pg_temp.t('a full plan refuses an upload', pg_temp.code(format('insert into public.object_upload_intents (organization_id, resource_type, resource_id, bucket, object_key, file_name, expected_mime_type, expected_size_bytes, expected_checksum, requested_by, expires_at) values (%L, ''organization'', %L, ''b'', ''k-sql-test'', ''f'', ''image/png'', 2000000000, ''c'', %L, now())', pg_temp.org(), pg_temp.org(), pg_temp.person(pg_temp.org(), 'client_admin'))) = 'PLAN_STORAGE_FULL');
select pg_temp.t('a small upload still works', pg_temp.code(format('insert into public.object_upload_intents (organization_id, resource_type, resource_id, bucket, object_key, file_name, expected_mime_type, expected_size_bytes, expected_checksum, requested_by, expires_at) values (%L, ''organization'', %L, ''b'', ''k-sql-test'', ''f'', ''image/png'', 2000, ''c'', %L, now())', pg_temp.org(), pg_temp.org(), pg_temp.person(pg_temp.org(), 'client_admin'))) not like 'PLAN%');
select pg_temp.be(pg_temp.person(pg_temp.org(), 'client_admin'));
-- The plan allows one a month: make it first, because early in a month none exists yet.
select pg_temp.code('select public.request_report_export(''LEADS'')');
select pg_temp.t('reports stop at the monthly limit', pg_temp.code('select public.request_report_export(''LEADS'')') = 'PLAN_REPORT_LIMIT');
select pg_temp.t('admins see their plan usage', (public.get_my_plan_usage() ->> 'plan') = 'SQL test plan');
select pg_temp.t('admins are warned', exists (select 1 from app_private.current_admin_problems() p where p.organization_id = pg_temp.org() and p.kind = 'PLAN_LIMIT' and p.detail like '%used.%'));
select pg_temp.be(pg_temp.person(pg_temp.org(), 'telecaller_bdc'));
select pg_temp.t('a telecaller does not see the plan', pg_temp.code('select public.get_my_plan_usage()') = 'PLAN_VIEW_PERMISSION_REQUIRED');
select pg_temp.t('a telecaller cannot read another dealership''s plan', pg_temp.code(format('select public.get_platform_plan_usage(%L)', pg_temp.org())) = 'PLATFORM_ADMIN_REQUIRED');

-- Module usage
select pg_temp.be(null);
select public.record_module_usage(current_date - 60, current_date);
select pg_temp.t('module usage is counted', (select sum(quantity) from public.module_usage where organization_id = pg_temp.org()) > 0);
select pg_temp.t('counting again changes nothing', public.record_module_usage(current_date - 60, current_date) = 0);

-- Module switch
create function pg_temp.switch(k text, on_ boolean) returns void language sql as $$
  update public.organization_module_entitlements e set enabled = $2 from public.modules m where m.id = e.module_id and m.module_key = $1 and e.organization_id = pg_temp.org() $$;
create temp table the_booking as select d.id as case_id, d.booking_id from public.delivery_cases d join public.bookings b on b.id = d.booking_id and b.finance_required
  where d.organization_id = pg_temp.org() and d.deleted_at is null and not app_private.booking_insured(d.booking_id) and not app_private.booking_rto_cleared(d.booking_id)
  and not app_private.booking_finance_cleared(d.booking_id) limit 1;
select pg_temp.t('a waiting booking was found', (select count(*) from the_booking) = 1);
select pg_temp.be(pg_temp.person(pg_temp.org(), 'finance_manager'));
select pg_temp.t('finance works while on', app_private.has_permission(pg_temp.org(), 'finance.view') and pg_temp.code('select public.get_finance_dashboard()') in ('OK') or app_private.has_permission(pg_temp.org(), 'finance.manage'));
select pg_temp.switch('finance', false);
select pg_temp.t('finance is refused while off', not app_private.has_permission(pg_temp.org(), 'finance.view') and not app_private.has_permission(pg_temp.org(), 'finance.manage'));
select pg_temp.t('the case list gives nothing', (select coalesce(cardinality(full_branch_ids), 0) from app_private.operational_case_actor_scope(pg_temp.org(), 'FINANCE')) = 0);
select pg_temp.t('scope is refused too', not (select granted from app_private.resolve_permission_record_scope(pg_temp.org(), array['finance.view'])));
select pg_temp.t('the screen loses the buttons', not (public.get_workspace_bootstrap() -> 'permissions') ? 'finance.view');
select pg_temp.t('other modules stay on', not app_private.module_off(pg_temp.org(), 'rto'));
select pg_temp.t('the core stays on', not app_private.module_off(pg_temp.org(), 'leads'));
select pg_temp.t('delivery stops waiting for the loan', app_private.booking_finance_cleared((select booking_id from the_booking)));
select pg_temp.switch('finance', true); select pg_temp.switch('insurance', false); select pg_temp.switch('rto', false); select pg_temp.switch('inventory', false);
select pg_temp.t('delivery stops waiting for insurance, registration and stock', not (app_private.delivery_readiness(d) -> 'blocked_by' ?| array['INSURANCE', 'REGISTRATION', 'CAR']))
from public.delivery_cases d where d.id = (select case_id from the_booking);
select pg_temp.switch('insurance', true); select pg_temp.switch('rto', true); select pg_temp.switch('inventory', true);
select pg_temp.t('switched on again, everything is back', app_private.has_permission(pg_temp.org(), 'finance.view') and app_private.delivery_readiness(d) -> 'blocked_by' ?& array['INSURANCE', 'REGISTRATION', 'FINANCE'])
from public.delivery_cases d where d.id = (select case_id from the_booking);
select pg_temp.switch('ai', false);
select pg_temp.t('AI off refuses AI', pg_temp.code(format('select app_private.assert_ai_feature_enabled(%L, ''call_transcription'')', pg_temp.org())) = 'AI_FEATURE_DISABLED');

select n || ' ' || case when ok then 'ok   ' else 'FAIL ' end || what from check_results order by n;
do $$ begin if exists (select 1 from check_results where not ok) then raise exception 'platform plan checks failed'; end if; end $$;
rollback;
