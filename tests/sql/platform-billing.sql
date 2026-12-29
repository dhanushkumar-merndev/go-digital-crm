-- Payments and profit (202612280012). Rolled back; nothing stays.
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
-- This suite's own price and bills only.
delete from public.platform_payments where organization_id = pg_temp.org();
delete from public.platform_bills where organization_id = pg_temp.org();
delete from public.organization_billing where organization_id = pg_temp.org();

select pg_temp.be((select a.user_id from public.user_role_assignments a join public.roles r on r.id = a.role_id join public.profiles p on p.id = a.user_id and p.active where r.role_key = 'super_admin' and a.active and p.organization_id is null limit 1));
-- Bills from 31 January 2026: made in one go on a copy that starts there.
create function pg_temp.days_of() returns setof date language plpgsql as $$ begin
  update public.organization_billing set cycle = 'MONTHLY', next_bill_on = '2026-01-31', bill_day = 31 where organization_id = pg_temp.org();
  delete from public.platform_payments where organization_id = pg_temp.org(); delete from public.platform_bills where organization_id = pg_temp.org();
  perform app_private.make_plan_bills(pg_temp.org());
  return query select due_on from public.platform_bills where organization_id = pg_temp.org() order by due_on limit 3;
end $$;
create temp table before_all as select public.get_platform_billing_overview() as o, public.get_platform_profit(1) as p;
insert into public.subscription_plans (id, name) values ('11111111-1111-4111-8111-111111111111', 'SQL test plan');
select public.save_platform_subscription_plan('11111111-1111-4111-8111-111111111111', 'SQL test plan', true, '{}', gen_random_uuid(), '{"price_monthly_inr": 5000, "price_yearly_inr": 50000}');
update public.organizations set plan_id = '11111111-1111-4111-8111-111111111111' where id = pg_temp.org();
select pg_temp.t('the plan keeps its price', (select price_monthly_inr = 5000 and price_yearly_inr = 50000 from public.subscription_plans where id = '11111111-1111-4111-8111-111111111111'));
select pg_temp.t('settings are saved', public.save_organization_billing(pg_temp.org(), 'MONTHLY', null, null, (app_private.india_today() - interval '1 month')::date, null, 0, 'First set up') = 1);
select pg_temp.t('an old version is refused', pg_temp.code(format('select public.save_organization_billing(%L, ''MONTHLY'', null, null, null, null, 0, ''Second try'')', pg_temp.org())) = 'BILLING_CHANGED');
select pg_temp.t('bills are made for last month and now', (select count(*) = 2 and bool_and(amount_inr = 5000) from public.platform_bills where organization_id = pg_temp.org()));
select app_private.make_plan_bills(pg_temp.org());
select pg_temp.t('running again makes none', (select count(*) from public.platform_bills where organization_id = pg_temp.org()) = 2);
select pg_temp.t('last month is late', (select state from app_private.billing_rows() where organization_id = pg_temp.org()) = 'LATE');
create temp table bill as select id from public.platform_bills where organization_id = pg_temp.org() order by due_on limit 1;
select public.record_platform_payment((select id from bill), 2000, app_private.india_today(), 'UPI', 'ref', 'GDM/1', '22222222-2222-4222-8222-222222222222');
select public.record_platform_payment((select id from bill), 2000, app_private.india_today(), 'UPI', 'ref', 'GDM/1', '22222222-2222-4222-8222-222222222222');
select pg_temp.t('the same payment counts once', (select paid_inr from public.platform_bills where id = (select id from bill)) = 2000);
select pg_temp.t('more than the bill is refused', pg_temp.code(format('select public.record_platform_payment(%L, 3001, app_private.india_today(), ''UPI'', null, null, gen_random_uuid())', (select id from bill))) = 'PAYMENT_ABOVE_BILL');
select pg_temp.t('a date in the future is refused', pg_temp.code(format('select public.record_platform_payment(%L, 1, app_private.india_today() + 1, ''UPI'', null, null, gen_random_uuid())', (select id from bill))) = 'INVALID_PAYMENT');
select pg_temp.t('a paid bill cannot be cancelled', pg_temp.code(format('select public.cancel_platform_bill(%L, ''Mistake here'')', (select id from bill))) = 'BILL_HAS_PAYMENTS');
create temp table second as select public.record_platform_payment((select id from bill), 3000, app_private.india_today(), 'BANK', null, null, gen_random_uuid()) as id;
select pg_temp.t('fully paid', (select app_private.bill_state(b) from public.platform_bills b where id = (select id from bill)) = 'PAID');
select pg_temp.t('money in this month goes up by 5,000', (public.get_platform_billing_overview() ->> 'received_this_month')::numeric = (select (o ->> 'received_this_month')::numeric + 5000 from before_all));
select pg_temp.t('profit counts it too', (public.get_platform_profit(1) #>> '{totals,paid}')::numeric = (select (p #>> '{totals,paid}')::numeric + 5000 from before_all));
select pg_temp.t('what is left adds up', (select bool_and(abs((r ->> 'paid')::numeric + (r ->> 'calling')::numeric - (r ->> 'call_cost')::numeric - (r ->> 'email_cost')::numeric - (r ->> 'left')::numeric) < 0.05) from jsonb_array_elements(public.get_platform_profit(12) -> 'rows') r));
select public.reverse_platform_payment((select id from second), 'Typed twice'); select public.reverse_platform_payment((select id from second), 'Typed twice');
select pg_temp.t('taking a payment back works once', (select paid_inr from public.platform_bills where id = (select id from bill)) = 2000);
select pg_temp.t('page and filter agree', (select (public.get_platform_billing_page(null, 'LATE') ->> 'total')::int = (public.get_platform_billing_overview() #>> '{counts,late}')::int));
select pg_temp.t('a special price wins', public.save_organization_billing(pg_temp.org(), 'YEARLY', 30000, app_private.india_today() + 20, app_private.india_today() + 21, null, 1, 'Special offer') = 2);
select pg_temp.t('it is the price used', app_private.billing_price(pg_temp.org()) = 30000);
select pg_temp.t('the 31st stays the 31st', (select array_agg(extract(day from due)::int order by due) from pg_temp.days_of() due) = array[31, 28, 31]);
select pg_temp.t('every step is in the audit log', (select count(*) from public.audit_logs where organization_id = pg_temp.org() and action like 'billing.%' and created_at >= now()) >= 5);
select pg_temp.be(pg_temp.person(pg_temp.org(), 'business_owner'));
select pg_temp.t('the owner sees the bills', jsonb_array_length(public.get_my_platform_bills() -> 'bills') > 2);
select pg_temp.t('the owner cannot record a payment', pg_temp.code(format('select public.record_platform_payment(%L, 1, app_private.india_today(), ''UPI'', null, null, gen_random_uuid())', (select id from bill))) = 'PLATFORM_ADMIN_REQUIRED');
select pg_temp.be(pg_temp.person(pg_temp.org(), 'gm_sales_executive'));
select pg_temp.t('a GM does not see the bills', pg_temp.code('select public.get_my_platform_bills()') = 'BILLS_PERMISSION_REQUIRED');
select pg_temp.t('a GM does not see profit', pg_temp.code('select public.get_platform_profit(1)') = 'PLATFORM_ADMIN_REQUIRED');

select n || ' ' || case when ok then 'ok   ' else 'FAIL ' end || what from check_results order by n;
do $$ begin if exists (select 1 from check_results where not ok) then raise exception 'platform billing checks failed'; end if; end $$;
rollback;
