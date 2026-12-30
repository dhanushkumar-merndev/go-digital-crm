-- The old car's money, from the quotation to Delivery (faults found 2026-12-30): it is a payment, taken off once,
-- and it is not a discount. As the real demo users, in one transaction that is rolled back.
--
--   npm run test:exchange-money:sql

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;
create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin if ok is not true then raise exception 'FAILED: %', label; end if; return 'ok  ' || label; end $$;
create function pg_temp.expect_error(statement text, message text, label text) returns text language plpgsql as $$
begin
  begin execute statement; exception when others then
    if sqlerrm = message then return 'ok  ' || label; end if;
    raise exception 'FAILED: % (got %)', label, sqlerrm; end;
  raise exception 'FAILED: % (no error)', label;
end $$;
create function pg_temp.act_as(user_id uuid) returns void language plpgsql as $$
declare sid uuid := gen_random_uuid();
begin
  insert into auth.sessions (id, user_id, aal, created_at, updated_at) values (sid, act_as.user_id, 'aal2', now(), now());
  perform set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated', 'aal', 'aal2', 'session_id', sid)::text, true);
end $$;
create function pg_temp.v(case_id uuid) returns bigint language sql as $$ select version from public.exchange_cases where id = case_id $$;
create function pg_temp.c(case_id uuid) returns setof public.exchange_cases language sql as $$ select * from public.exchange_cases where id = case_id $$;
create function pg_temp.q(quote uuid) returns setof public.quotations language sql as $$ select * from public.quotations where id = quote $$;
-- What Delivery asks for.
create function pg_temp.pay(booking uuid) returns jsonb language sql as $$
  select app_private.delivery_payment_position(d) from public.delivery_cases d where d.booking_id = booking and d.deleted_at is null $$;
-- A car of 20,00,000 with insurance 80,000 and registration 1,20,000: on road 22,00,000.
create function pg_temp.lines(old_car_type text, old_car numeric, discount numeric) returns jsonb language sql as $$
  select jsonb_build_array(
      jsonb_build_object('item_type', 'VEHICLE', 'description', 'Car', 'quantity', 1, 'unit_price', 2000000, 'adjustment', 0),
      jsonb_build_object('item_type', 'INSURANCE', 'description', 'Insurance', 'quantity', 1, 'unit_price', 80000, 'adjustment', 0),
      jsonb_build_object('item_type', 'OTHER', 'description', 'Registration Charges', 'quantity', 1, 'unit_price', 120000, 'adjustment', 0))
    || case when old_car > 0 then jsonb_build_array(jsonb_build_object('item_type', old_car_type, 'description', 'Exchange Value',
         'quantity', 1, 'unit_price', 0, 'adjustment', -old_car)) else '[]'::jsonb end
    || case when discount > 0 then jsonb_build_array(jsonb_build_object('item_type', 'DISCOUNT', 'description', 'Dealer Discount',
         'quantity', 1, 'unit_price', 0, 'adjustment', -discount)) else '[]'::jsonb end $$;
create function pg_temp.quote(lead uuid, items jsonb) returns uuid language sql as $$
  select (public.save_quotation(null, null, lead, items, gen_random_uuid()) ->> 'id')::uuid $$;
-- Inspection, price, offer and the customer's yes, as the Exchange desk does it.
create function pg_temp.agree(case_id uuid, desk uuid, price numeric, loan numeric) returns void language plpgsql as $$
begin
  perform pg_temp.act_as(desk);
  perform public.update_exchange_case_work(case_id, pg_temp.v(case_id), 'TAKE');
  perform public.schedule_exchange_inspection(case_id, pg_temp.v(case_id), now(), 'SHOWROOM');
  perform public.save_exchange_inspection(case_id, pg_temp.v(case_id), jsonb_build_object(
    'items', (select jsonb_agg(jsonb_build_object('code', code, 'grade', 'GOOD')) from public.exchange_inspection_items where exchange_case_id = case_id),
    'condition_grade', 'GOOD', 'vehicle', jsonb_build_object('odometer_km', 42000), 'complete', true,
    'checks', jsonb_build_object('rc_verified', true, 'insurance_type', 'COMPREHENSIVE', 'insurance_valid_until', current_date + 200,
      'hypothecated', loan > 0) || case when loan > 0 then jsonb_build_object('loan_bank', 'HDFC Bank', 'loan_outstanding', loan) else '{}'::jsonb end));
  perform public.propose_exchange_price(case_id, pg_temp.v(case_id), price + 40000, 20000, price);
  perform public.make_exchange_offer(case_id, pg_temp.v(case_id), price, null, 'CALL');
  perform public.answer_exchange_offer(case_id, pg_temp.v(case_id), 'ACCEPT');
  perform public.set_exchange_papers(case_id, pg_temp.v(case_id), (select jsonb_agg(jsonb_build_object('id', id, 'state', 'RECEIVED'))
    from public.exchange_paper_items where exchange_case_id = case_id and needed_for = 'PICKUP'));
end $$;

select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)' \gset
select id as branch from public.branches where organization_id = :'org' and name = 'Bengaluru Demo Showroom' \gset
select id as desk from public.profiles where email = 'exchange-manager@demo.go-digital.invalid' \gset
select id as sc from public.profiles where email = 'sales-consultant@demo.go-digital.invalid' \gset
select id as tm from public.profiles where email = 'team-manager@demo.go-digital.invalid' \gset
select id as other from public.profiles where email = 'sales-consultant@sapphire.demo.go-digital.invalid' \gset
delete from public.approval_rules where organization_id = :'org';
delete from public.owner_limits where organization_id = :'org';
select (array_agg(id))[1] as lead1, (array_agg(id))[2] as lead2, (array_agg(id))[3] as lead3 from (
  select l.id from public.leads l where l.organization_id = :'org' and l.assigned_user_id = :'sc' and l.branch_id = :'branch'
    and l.customer_id is not null and l.lifecycle_status <> 'Lost' and l.deleted_at is null
    and not exists (select 1 from public.bookings b where b.lead_id = l.id)
    and not exists (select 1 from public.exchange_cases c where c.lead_id = l.id)
  order by l.created_at desc limit 3) l \gset
select v.id as variant from public.vehicle_variants v where v.organization_id = :'org' and v.active limit 1 \gset
select pg_temp.expect(:'lead3' <> '' and :'desk' <> '' and :'tm' <> '' and :'variant' <> '', 'demo people, leads and a car found');

-- ------------------------------------------------------------------ the quotation
select pg_temp.act_as(:'sc');
select pg_temp.expect(public.get_quotation_rules(:'branch') @> '{"exchange_desk": true, "limit_by_role": false, "limit_percent": 10}',
  'the form knows there is an Exchange desk and a 10% limit');
select pg_temp.quote(:'lead1', pg_temp.lines('EXCHANGE', 450000, 0)) as q1 \gset
select pg_temp.expect((select total_amount = 2200000 and approval_status = 'NOT_REQUIRED' and status = 'DRAFT' from pg_temp.q(:'q1')),
  'an old car of 4,50,000 leaves the price at 22,00,000 and needs no approval');
select pg_temp.quote(:'lead1', pg_temp.lines('DISCOUNT', 450000, 0)) as q2 \gset
select pg_temp.expect((select total_amount = 2200000 and approval_status = 'NOT_REQUIRED' from pg_temp.q(:'q2'))
  and (select item_type = 'EXCHANGE' from public.quotation_items where quotation_id = :'q2' and description = 'Exchange Value'),
  'a page opened before the release saves the old car the same way');
select (public.get_quotation_approval_summary() ->> 'discount_requested')::numeric as asked \gset
select pg_temp.quote(:'lead1', pg_temp.lines('EXCHANGE', 450000, 300000)) as q3 \gset
select pg_temp.expect((select total_amount = 1900000 and approval_status = 'PENDING' from pg_temp.q(:'q3'))
  and (select (requested_change ->> 'discount_amount')::numeric = 300000 from public.approvals where resource_id = :'q3'),
  'a real discount above the limit still asks, for the discount only');
select pg_temp.expect((public.get_quotation_approval_summary() ->> 'discount_requested')::numeric = :asked + 300000,
  'the approvals page adds up the discount, not the old car');
select pg_temp.quote(:'lead1', pg_temp.lines('EXCHANGE', 450000, 100000)) as q4 \gset
select pg_temp.expect((select approval_status = 'NOT_REQUIRED' from pg_temp.q(:'q4')), 'a small discount next to an old car needs no approval');
select pg_temp.expect_error(format('select pg_temp.quote(%L, pg_temp.lines(''EXCHANGE'', 2300000, 0))', :'lead1'),
  'INVALID_QUOTATION_TOTAL', 'the old car cannot be worth more than the new one');
select pg_temp.expect_error(format('select pg_temp.quote(%L, %L::jsonb)', :'lead1',
  '[{"item_type":"VEHICLE","description":"Car","quantity":1,"unit_price":2000000,"adjustment":0},{"item_type":"EXCHANGE","description":"Exchange Value","quantity":1,"unit_price":5,"adjustment":-1}]'),
  'INVALID_QUOTATION_ITEM', 'an old car line carries no price of its own');
select pg_temp.expect_error(format('select public.get_quotation_rules(%L)', gen_random_uuid()), 'BRANCH_NOT_FOUND', 'an unknown branch is refused');
select pg_temp.act_as(:'other');
select pg_temp.expect_error(format('select public.get_quotation_rules(%L)', :'branch'), 'BRANCH_NOT_FOUND', 'another dealership cannot read the rules');

-- ------------------------------------------------------------------ booking, Delivery, pickup
select pg_temp.act_as(:'sc');
set local role authenticated;
select pg_temp.expect((select count(*) = 3 and bool_and((r ->> 'exchange_value')::numeric = 450000) and not bool_or(r ->> 'id' = :'q3')
  from jsonb_array_elements(public.get_lead_bookable_quotations(:'lead1')) r), 'the booking form lists the lead''s quotations with their old car');
reset role;
select pg_temp.act_as(:'sc');
select (public.quick_book_lead(:'lead1', :'q1', (select version from pg_temp.q(:'q1')), null, 25000, false, false,
  current_date + 10, gen_random_uuid(), :'variant', 'White') ->> 'id')::uuid as b1 \gset
select pg_temp.expect((select total_value = 2200000 and exchange_required from public.bookings where id = :'b1'),
  'the booking is worth the full price and is marked as an exchange by itself');
select id as c1 from public.exchange_cases where booking_id = :'b1' and deleted_at is null \gset
select pg_temp.expect((select status = 'REQUESTED' and customer_expected_value is not null from pg_temp.c(:'c1')),
  'the Exchange desk gets the car, with the price the customer expects');
select pg_temp.expect((pg_temp.pay(:'b1') ->> 'due_now')::numeric = 2200000, 'until the price is agreed the full amount is due');
select pg_temp.agree(:'c1', :'desk', 450000, 0);
select pg_temp.expect(pg_temp.pay(:'b1') @> '{"payable": 2200000, "exchange_pending": 450000, "due_now": 1750000}',
  'once agreed Delivery asks for 17,50,000: the old car is taken off once');
insert into public.booking_payments (organization_id, branch_id, booking_id, amount, payment_mode, received_at, received_by, request_id)
values (:'org', :'branch', :'b1', 1300000, 'BANK_TRANSFER', now(), :'sc', gen_random_uuid());
select pg_temp.expect(not (pg_temp.pay(:'b1') ->> 'covered')::boolean and (pg_temp.pay(:'b1') ->> 'due_now')::numeric = 450000,
  'paying 13,00,000 is not enough any more');
insert into public.booking_payments (organization_id, branch_id, booking_id, amount, payment_mode, received_at, received_by, request_id)
values (:'org', :'branch', :'b1', 450000, 'UPI', now(), :'sc', gen_random_uuid());
select pg_temp.expect((pg_temp.pay(:'b1') ->> 'covered')::boolean, 'paying 17,50,000 covers it');
select pg_temp.expect(not exists (select 1 from app_private.retail_rows(:'org', now() - interval '1 day', now() + interval '1 day') r where r.booking_id = :'b1'),
  'not retailed while the old car is still with the customer');
select pg_temp.act_as(:'desk');
select pg_temp.expect((public.complete_exchange_pickup(:'c1', pg_temp.v(:'c1'), '{"odometer_km": 42010, "condition_same": true}') ->> 'credit_amount')::numeric = 450000,
  'taking the old car in credits 4,50,000');
select pg_temp.expect((select app_private.booking_payment_summary(b) @> '{"payable": 2200000, "paid": 2200000, "balance": 0, "status": "PAID"}'
  from public.bookings b where b.id = :'b1'), 'the money adds up to exactly 22,00,000');
select pg_temp.expect((select r.value = 2200000 from app_private.retail_rows(:'org', now() - interval '1 day', now() + interval '1 day') r where r.booking_id = :'b1'),
  'it now counts as retailed at the full price');

-- ------------------------------------------------------------------ the sale's figures
select pg_temp.act_as(:'tm');
create temp table before_sale as select (public.get_team_sales_value(current_date, current_date) ->> 'discount')::numeric as discount,
  (public.get_team_sales_value(current_date, current_date) ->> 'total')::numeric as total;
select pg_temp.act_as(:'sc');
select (public.quick_book_lead(:'lead2', null, null, pg_temp.lines('EXCHANGE', 450000, 100000), 25000, false, true,
  current_date + 10, gen_random_uuid(), :'variant', 'White') ->> 'id')::uuid as b2 \gset
select pg_temp.expect((select total_value = 2100000 from public.bookings where id = :'b2'), 'Book now keeps the old car out of the price too');
select pg_temp.act_as(:'tm');
select pg_temp.expect((public.get_team_sales_value(current_date, current_date) ->> 'discount')::numeric - discount = 100000
  and (public.get_team_sales_value(current_date, current_date) ->> 'total')::numeric - total = 2100000,
  'the team''s sale goes up by 21,00,000 with a discount of 1,00,000') from before_sale;

-- ------------------------------------------------------------------ no Exchange module: nobody checks the old car
insert into public.organization_module_entitlements (organization_id, module_id, enabled)
select :'org', m.id, true from public.modules m where m.active on conflict do nothing;
update public.organization_module_entitlements e set enabled = false from public.modules m
where m.id = e.module_id and m.module_key = 'exchange' and e.organization_id = :'org';
select pg_temp.act_as(:'sc');
select pg_temp.expect(public.get_quotation_rules(:'branch') @> '{"exchange_desk": false}', 'the form knows there is no Exchange desk');
select pg_temp.quote(:'lead3', pg_temp.lines('EXCHANGE', 450000, 0)) as q5 \gset
select pg_temp.expect((select total_amount = 1750000 and approval_status = 'PENDING' from pg_temp.q(:'q5')),
  'without the desk the old car lowers the price and a manager must approve it');
select pg_temp.act_as(:'tm');
select public.decide_quotation_approval(:'q5', (select version from pg_temp.q(:'q5')), 'APPROVED', 'ok', gen_random_uuid()) is not null as ignored \gset
select pg_temp.act_as(:'sc');
select (public.quick_book_lead(:'lead3', :'q5', (select version from pg_temp.q(:'q5')), null, 25000, false, false,
  current_date + 10, gen_random_uuid(), :'variant', 'White') ->> 'id')::uuid as b3 \gset
select pg_temp.expect((select total_value = 1750000 from public.bookings where id = :'b3'), 'the booking has the lower price');
-- The module is switched on later and the desk takes the same car, which still has a loan of 1,00,000.
update public.organization_module_entitlements e set enabled = true from public.modules m
where m.id = e.module_id and m.module_key = 'exchange' and e.organization_id = :'org';
update public.bookings set exchange_required = true where id = :'b3';
select id as c3 from public.exchange_cases where booking_id = :'b3' and deleted_at is null \gset
select pg_temp.agree(:'c3', :'desk', 450000, 100000);
select pg_temp.expect(pg_temp.pay(:'b3') @> '{"payable": 1750000, "exchange_pending": 0, "due_now": 1750000}',
  'a car already taken off the price is not taken off again');
select pg_temp.expect((public.complete_exchange_pickup(:'c3', pg_temp.v(:'c3'), jsonb_build_object('odometer_km', 42010, 'condition_same', true,
    'loan_payoff_amount', 100000, 'loan_payoff_bank', 'HDFC Bank', 'loan_payoff_at', current_date)) ->> 'credit_amount')::numeric = 0
  and (select shortfall_amount = 100000 from pg_temp.c(:'c3'))
  and not exists (select 1 from public.booking_payments where booking_id = :'b3' and payment_mode = 'EXCHANGE'),
  'no second credit, and the loan we paid is shown as owed');
rollback;
