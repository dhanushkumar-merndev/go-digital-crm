-- The customer journeys that are not the usual one: a company leasing a car, a cash buyer, a lost lead
-- that comes back, a cancelled booking and a returning customer. As the people who do it, rolled back.
--
--   npm run test:journeys:sql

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

select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)' \gset
delete from public.approval_rules where organization_id = :'org';

-- A telecaller and a consultant of one team. The team with the fewest telecallers, because round robin may
-- give a new lead to the other one.
select tc.user_id as tc, sc.user_id as sc, t.id as team, t.branch_id as branch
from public.teams t
join lateral (select m.user_id from public.team_members m join public.profiles p on p.id = m.user_id and p.active
  join public.user_role_assignments a on a.user_id = m.user_id and a.active join public.roles r on r.id = a.role_id and r.role_key = 'telecaller_bdc'
  where m.team_id = t.id and m.active order by p.email limit 1) tc on true
join lateral (select m.user_id from public.team_members m join public.profiles p on p.id = m.user_id and p.active
  join public.user_role_assignments a on a.user_id = m.user_id and a.active join public.roles r on r.id = a.role_id and r.role_key = 'sales_consultant'
  where m.team_id = t.id and m.active and m.eligible_for_qualified_leads order by p.email limit 1) sc on true
where t.organization_id = :'org' order by (t.branch_id = '4a274874-9f3f-41e9-ba61-c9b0b34cf20f') desc,
  (select count(*) from public.team_members m join public.user_role_assignments a on a.user_id = m.user_id and a.active
    join public.roles r on r.id = a.role_id and r.role_key = 'telecaller_bdc' where m.team_id = t.id and m.active), t.id
limit 1 \gset
select pg_temp.expect(:'tc' <> '' and :'sc' <> '', 'demo people found');

create function pg_temp.new_lead(org uuid, branch uuid, team uuid, who text, phone text) returns uuid language plpgsql as $$
declare made jsonb;
begin
  select to_jsonb(l) into made from public.create_lead(org, branch, team, 'Manual', who, phone, null, null, null, 'City') l;
  return coalesce(made ->> 'id', made ->> 'lead_id', made #>> '{create_lead,id}', made #>> '{}')::uuid;
end $$;
create function pg_temp.stamp(lead uuid) returns timestamptz language sql volatile as $$ select updated_at from public.leads where id = lead $$;
create function pg_temp.patch(lead uuid, p jsonb, why text) returns text language plpgsql as $$
begin perform public.update_lead(lead, pg_temp.stamp(lead), p, why); return 'saved'; end $$;
-- Customer, contact and handoff to the consultant.
create function pg_temp.to_sales(lead uuid, sc uuid, person jsonb) returns text language plpgsql as $$
begin
  perform public.resolve_lead_customer(lead, pg_temp.stamp(lead), 'CREATE_NEW', 'New customer', gen_random_uuid(), null, person);
  perform public.record_telecaller_lead_contact(lead, 'CALL');
  perform public.transfer_lead_to_sales(lead, sc, 'Wants a quotation');
  return (select lifecycle_status::text from public.leads where id = lead);
end $$;
create function pg_temp.book(lead uuid, finance boolean, exchange boolean) returns uuid language plpgsql as $$
begin
  perform public.quick_book_lead(lead, null, null, jsonb_build_array(jsonb_build_object(
    'item_type','VEHICLE','description','City','quantity',1,'unit_price',1200000,'adjustment',0)),
    25000, finance, exchange, current_date + 20, gen_random_uuid(), null, null);
  return (select id from public.bookings where lead_id = lead and status <> 'CANCELLED' limit 1);
end $$;

-- ------------------------------------------------------------------ a cash buyer, no old car
select pg_temp.act_as(:'tc');
select pg_temp.new_lead(:'org', :'branch', :'team', 'Journey Cash', '+919000011101') as cash \gset
select pg_temp.expect_error(format('select public.transfer_lead_to_sales(%L,%L,%L)', :'cash', :'sc', 'x y z'),
  'LEAD_CUSTOMER_REQUIRED', 'no handoff before the customer is known');
select pg_temp.expect(pg_temp.to_sales(:'cash', :'sc', '{"full_name":"Journey Cash","primary_phone":"+919000011101"}') = 'Transferred to Sales', 'the cash buyer reaches Sales');
select pg_temp.act_as(:'sc');
select pg_temp.book(:'cash', false, false) as cash_booking \gset
select pg_temp.expect(not exists (select 1 from public.finance_cases where booking_id = :'cash_booking' and status <> 'CANCELLED'), 'cash opens no finance case');
select pg_temp.expect(not exists (select 1 from public.exchange_cases where booking_id = :'cash_booking' and status <> 'CANCELLED'), 'no old car opens no exchange case');
select pg_temp.expect((select count(*) from public.insurance_cases where booking_id = :'cash_booking') = 1
  and (select count(*) from public.rto_cases where booking_id = :'cash_booking') = 1
  and (select count(*) from public.delivery_cases where booking_id = :'cash_booking') = 1, 'insurance, RTO and delivery open once each');

-- ------------------------------------------------------------------ the customer cancels
select pg_temp.expect_error(format('select public.transition_booking_status(%L,1,%L,null,null,gen_random_uuid())', :'cash_booking', 'CANCELLED'),
  'INVALID_BOOKING_TRANSITION', 'cancelling needs a reason');
select public.transition_booking_status(:'cash_booking', (select version from public.bookings where id = :'cash_booking'), 'CANCELLED', 'Changed mind', null, gen_random_uuid()) is not null;
select pg_temp.expect((select status::text from public.bookings where id = :'cash_booking') = 'CANCELLED', 'the booking is cancelled');
select pg_temp.expect((select bool_and(s = 'CANCELLED') and count(*) = 3 from (
  select status::text s from public.insurance_cases where booking_id = :'cash_booking' union all
  select status::text from public.rto_cases where booking_id = :'cash_booking' union all
  select status::text from public.delivery_cases where booking_id = :'cash_booking') x), 'every department case closes with it');
select pg_temp.expect_error(format('select public.transition_booking_status(%L,%s,%L,%L,null,gen_random_uuid())', :'cash_booking',
  (select version from public.bookings where id = :'cash_booking'), 'CONFIRMED', 'Back again'), 'INVALID_BOOKING_TRANSITION', 'a cancelled booking stays cancelled');
-- They come back: the same lead can be booked again and the desks start afresh.
select pg_temp.book(:'cash', true, true) as again \gset
select pg_temp.expect(:'again' <> :'cash_booking', 'the customer can book again');
select pg_temp.expect((select count(*) from public.finance_cases where booking_id = :'again' and status <> 'CANCELLED') = 1
  and (select count(*) from public.exchange_cases where booking_id = :'again' and status <> 'CANCELLED') = 1, 'now with a loan and an old car');

-- ------------------------------------------------------------------ a returning customer
select customer_id as person from public.leads where id = :'cash' \gset
select pg_temp.act_as(:'tc');
select pg_temp.new_lead(:'org', :'branch', :'team', 'Journey Cash', '09000011101') as second \gset
select pg_temp.expect((select customer_id is null from public.leads where id = :'second'), 'the same phone never links by itself');
select public.resolve_lead_customer(:'second', pg_temp.stamp(:'second'), 'LINK_EXISTING', 'Same person', gen_random_uuid(), :'person', null) is not null;
select pg_temp.expect((select count(*) from public.leads where customer_id = :'person') = 2, 'one customer, two enquiries');

-- ------------------------------------------------------------------ lost, then back
select pg_temp.expect_error(format('select pg_temp.patch(%L, %L, null)', :'second', '{"lifecycle_status":"Lost"}'), 'CHANGE_REASON_REQUIRED', 'losing a lead needs a reason');
select pg_temp.patch(:'second', '{"lifecycle_status":"Lost","lost_reason":"Bought elsewhere"}', 'Bought elsewhere');
select pg_temp.expect((select lifecycle_status::text = 'Lost' and lost_reason is not null from public.leads where id = :'second'), 'the lead is lost with its reason');
select pg_temp.expect((select lifecycle_status::text from public.leads where id = :'cash') <> 'Lost', 'the first enquiry is untouched');
select pg_temp.patch(:'second', '{"lifecycle_status":"Contacted"}', 'Customer called back');
select pg_temp.expect((select lifecycle_status::text = 'Contacted' from public.leads where id = :'second'), 'it can be opened again');
select pg_temp.expect((select lost_reason is null from public.leads where id = :'second'), 'and no longer carries a lost reason');
select pg_temp.expect((select count(*) from public.lead_stage_history where lead_id = :'second') >= 2, 'both steps stay in the history');

-- ------------------------------------------------------------------ a company leasing a car
select pg_temp.new_lead(:'org', :'branch', :'team', 'Journey Fleet', '+919000011102') as fleet \gset
select pg_temp.expect_error(format('select public.set_lead_buyer_type(%L,%L,null,%L,gen_random_uuid())', :'fleet', 'COMPANY', '{"funding_mode":"LEASE"}'),
  'LEAD_COMPANY_NAME_REQUIRED', 'a company needs a name');
select pg_temp.expect_error(format('select public.set_lead_buyer_type(%L,%L,null,%L,gen_random_uuid())', :'fleet', 'COMPANY', '{"company_name":"Journey Pvt Ltd","gstin":"12345"}'),
  'LEAD_COMPANY_GSTIN_INVALID', 'a wrong GSTIN is refused');
select public.set_lead_buyer_type(:'fleet', 'COMPANY', null, '{"company_name":"Journey Pvt Ltd","gstin":"29ABCDE1234F1Z5","funding_mode":"LEASE","lease_type":"OPERATING","lessor_name":"Lease Co","lease_tenure_months":"48"}', gen_random_uuid()) is not null;
select pg_temp.expect((select funding_mode = 'LEASE' and lease_tenure_months = 48 from public.lead_company_profiles where lead_id = :'fleet'), 'the lease is saved');
select pg_temp.expect(pg_temp.to_sales(:'fleet', :'sc', '{"full_name":"Journey Fleet","primary_phone":"+919000011102"}') = 'Transferred to Sales', 'the company lead reaches Sales');
select pg_temp.act_as(:'sc');
select pg_temp.book(:'fleet', false, false) as fleet_booking \gset
select pg_temp.expect(:'fleet_booking' <> '', 'a leased company car can be booked');
select public.set_lead_buyer_type(:'fleet', 'INDIVIDUAL', (select version from public.lead_company_profiles where lead_id = :'fleet'), null, gen_random_uuid()) is not null;
select pg_temp.expect(exists (select 1 from public.lead_company_profiles where lead_id = :'fleet' and company_name = 'Journey Pvt Ltd'), 'changing to an individual keeps the company details');
rollback;
