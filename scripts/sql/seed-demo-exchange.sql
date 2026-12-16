-- Demo data for the Exchange desk, "Go Digital Demo Motors (Test Only)" only.
-- Undo with scripts/sql/unseed-demo-exchange.sql.
--
-- Before changing anything the seed writes one exchange_case_events row (event 'demo_seed') per
-- case of the organization, holding the case row, its inspection points and its papers; the
-- unseed restores from that snapshot. Cars it adds to customers are listed in the snapshot
-- ('added_vehicle'), cases it adds have a 'demo_seed' snapshot with "added": true, credits it posts
-- carry a reference starting 'DEMO-EXC-', and events it adds metadata "demo_seed_added". Run it
-- once; a second run stops with "already seeded".
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/seed-demo-exchange.sql
--
-- What it gives the desk:
--   * every exchange describes its old car (make, model, year, km, registration);
--   * open exchanges at every step: requests not taken, inspections booked today, tomorrow and
--     this week (one missed yesterday), cars inspected and waiting for a price, prices within the
--     limit and two above it waiting for the Manager, offers out (two expiring, one expired),
--     accepted cars with papers half in (two on a loan), cars taken in with the credit on the
--     booking and the RC transfer filed or not;
--   * three valuations asked from an enquiry before any booking;
--   * the Exchange Executive owning about half of the open work, so My cases is not empty;
--   * a timeline for each case.

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.profiles where email = 'exchange-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'exchange-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'sales-consultant@demo.go-digital.invalid') as sc
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

do $check$
begin
  if (select count(*) from ctx where org is not null and mgr is not null and exe is not null and sc is not null) <> 1 then
    raise exception 'Demo organization or Exchange demo users not found';
  end if;
  if exists (select 1 from public.exchange_case_events event_row, ctx
             where event_row.organization_id = ctx.org and event_row.event = 'demo_seed') then
    raise exception 'Exchange demo data is already seeded; run unseed-demo-exchange.sql first';
  end if;
end;
$check$;

-- Snapshot every case with its inspection points and papers.
insert into public.exchange_case_events (organization_id, exchange_case_id, event, metadata)
select case_row.organization_id, case_row.id, 'demo_seed',
  jsonb_build_object('case', to_jsonb(case_row),
    'items', coalesce((select jsonb_agg(to_jsonb(item_row)) from public.exchange_inspection_items item_row
                       where item_row.exchange_case_id = case_row.id), '[]'::jsonb),
    'papers', coalesce((select jsonb_agg(to_jsonb(paper_row)) from public.exchange_paper_items paper_row
                        where paper_row.exchange_case_id = case_row.id), '[]'::jsonb))
from public.exchange_cases case_row, ctx
where case_row.organization_id = ctx.org;

-- Three valuations asked from an enquiry, before any booking: open leads of the Sales Consultant
-- with a customer and no booking or exchange yet.
create temp table added (id uuid) on commit drop;
with picked as (
  select lead_row.id as lead_id, lead_row.branch_id, lead_row.customer_id
  from public.leads lead_row, ctx
  where lead_row.organization_id = ctx.org and lead_row.assigned_user_id = ctx.sc
    and lead_row.deleted_at is null and lead_row.customer_id is not null and lead_row.branch_id is not null
    and lead_row.lifecycle_status not in ('Lost')
    and not exists (select 1 from public.bookings booking_row where booking_row.lead_id = lead_row.id and booking_row.deleted_at is null)
    and not exists (select 1 from public.exchange_cases other where other.lead_id = lead_row.id and other.deleted_at is null)
  order by lead_row.updated_at desc
  limit 3
), inserted as (
  insert into public.exchange_cases (organization_id, branch_id, customer_id, lead_id, requested_by, created_by,
    status, priority, customer_expected_value, notes, created_at, updated_at)
  select ctx.org, picked.branch_id, picked.customer_id, picked.lead_id, ctx.sc, ctx.sc,
    'REQUESTED', 'NORMAL', null, 'Customer wants the exchange value before deciding on the variant.',
    now() - interval '1 day', now() - interval '1 day'
  from picked, ctx
  returning id
)
insert into added select id from inserted;

insert into public.exchange_case_events (organization_id, exchange_case_id, event, metadata)
select ctx.org, added.id, 'demo_seed', jsonb_build_object('added', true)
from added, ctx;

do $prepare$
declare
  case_id uuid;
begin
  for case_id in select id from added loop
    perform app_private.ensure_exchange_inspection(case_id);
    perform app_private.ensure_exchange_papers(case_id);
  end loop;
end;
$prepare$;

-- A car for every case that has none: popular used cars, numbered.
create temp table catalog (n integer, brand text, model text, variant text, fuel text, transmission text, base numeric) on commit drop;
insert into catalog values
  (0, 'Maruti Suzuki', 'Swift', 'VXI', 'Petrol', 'MANUAL', 520000),
  (1, 'Hyundai', 'i20', 'Asta', 'Petrol', 'MANUAL', 610000),
  (2, 'Honda', 'City', 'V CVT', 'Petrol', 'CVT', 820000),
  (3, 'Maruti Suzuki', 'Baleno', 'Zeta', 'Petrol', 'MANUAL', 560000),
  (4, 'Hyundai', 'Creta', 'SX Diesel', 'Diesel', 'MANUAL', 1150000),
  (5, 'Tata', 'Nexon', 'XZ+', 'Petrol', 'AMT', 780000),
  (6, 'Toyota', 'Innova Crysta', '2.4 GX', 'Diesel', 'MANUAL', 1650000),
  (7, 'Mahindra', 'XUV300', 'W8', 'Diesel', 'MANUAL', 840000),
  (8, 'Kia', 'Seltos', 'HTX', 'Petrol', 'MANUAL', 1120000),
  (9, 'Maruti Suzuki', 'Dzire', 'ZXI', 'CNG', 'MANUAL', 590000),
  (10, 'Renault', 'Kwid', 'RXT', 'Petrol', 'MANUAL', 260000),
  (11, 'Volkswagen', 'Polo', 'Highline', 'Petrol', 'AUTOMATIC', 540000);

create temp table cars on commit drop as
select case_row.id as case_id, case_row.customer_id,
  (row_number() over (order by case_row.created_at, case_row.id))::int as n
from public.exchange_cases case_row, ctx
where case_row.organization_id = ctx.org and case_row.deleted_at is null and case_row.vehicle_id is null;

alter table cars add column vehicle_id uuid;
update cars set vehicle_id = gen_random_uuid();

insert into public.customer_vehicles (id, organization_id, customer_id, registration, normalized_registration,
  brand, model, variant, model_year, fuel_type, transmission, odometer_km, ownership)
select cars.vehicle_id, ctx.org, cars.customer_id,
  'KA ' || lpad((1 + cars.n % 53)::text, 2, '0') || ' ' || chr(65 + (cars.n % 23)::int) || chr(66 + (cars.n * 7 % 23)::int)
    || ' ' || lpad((1000 + cars.n * 379 % 9000)::text, 4, '0'),
  'KA' || lpad((1 + cars.n % 53)::text, 2, '0') || chr(65 + (cars.n % 23)::int) || chr(66 + (cars.n * 7 % 23)::int)
    || lpad((1000 + cars.n * 379 % 9000)::text, 4, '0'),
  catalog.brand, catalog.model, catalog.variant, 2014 + (cars.n % 10)::int, catalog.fuel, catalog.transmission,
  12000 + (cars.n * 7919 % 95000)::int,
  (array['1st owner', '1st owner', '2nd owner', '1st owner', '3rd owner'])[1 + cars.n % 5]
from cars join catalog on catalog.n = cars.n % 12, ctx;

update public.exchange_cases case_row
set vehicle_id = cars.vehicle_id,
    transmission = coalesce(case_row.transmission, (select transmission from public.customer_vehicles where id = cars.vehicle_id)),
    odometer_km = coalesce(case_row.odometer_km, (select odometer_km from public.customer_vehicles where id = cars.vehicle_id)),
    customer_expected_value = coalesce(case_row.customer_expected_value,
      round(catalog.base * (1 - (2024 - (2014 + cars.n % 10)) * 0.04) / 5000) * 5000 + 40000)
from cars join catalog on catalog.n = cars.n % 12
where case_row.id = cars.case_id;

update public.exchange_case_events event_row
set metadata = event_row.metadata || jsonb_build_object('added_vehicle', cars.vehicle_id)
from cars
where event_row.event = 'demo_seed' and event_row.exchange_case_id = cars.case_id;

-- Open cases, numbered, and what each one becomes.
--    1-4   REQUESTED, not taken
--    5-7   REQUESTED, taken, no inspection yet
--    8-13  inspection booked: 8-9 today, 10-11 tomorrow, 12 in four days, 13 yesterday (missed)
--    14-16 inspected, waiting for a price
--    17-18 priced within the limit, not offered yet
--    19-20 priced above the limit, waiting for the Manager
--    21-26 offered: 21-23 valid five more days, 24-25 expiring tomorrow, 26 expired
--    27-32 accepted: 27-29 papers half in, 30-32 all pickup papers in (30-31 on a loan)
--    33-36 taken in, credit on the booking: 33-34 RC transfer filed, 35-36 not yet
create temp table plan on commit drop as
select case_row.id, case_row.booking_id, case_row.branch_id, case_row.customer_expected_value as expected,
  (row_number() over (order by case_row.lead_id is not null and case_row.booking_id is null desc,
                      case_row.created_at, case_row.id))::int as n
from public.exchange_cases case_row, ctx
where case_row.organization_id = ctx.org and case_row.deleted_at is null
  and case_row.status not in ('CANCELLED', 'REJECTED', 'COMPLETED');

alter table plan add column stage text, add column owner uuid, add column price numeric;
update plan set
  stage = case when booking_id is null then 'REQUESTED'
               when n <= 4 then 'NEW' when n <= 7 then 'REQUESTED' when n <= 13 then 'BOOKED'
               when n <= 16 then 'TO_PRICE' when n <= 18 then 'PRICED' when n <= 20 then 'APPROVAL'
               when n <= 26 then 'OFFERED' when n <= 32 then 'ACCEPTED' when n <= 36 then 'PICKED_UP'
               else 'REQUESTED' end,
  owner = case when n <= 4 and booking_id is not null then null
               when n % 2 = 0 then (select exe from ctx) else (select mgr from ctx) end,
  price = round(coalesce(expected, 500000) * (0.86 + (n % 5) * 0.015) / 5000) * 5000;
-- The two waiting for approval are priced above the Manager's limit.
update plan set price = greatest(price, (select approval_limit from public.exchange_settings s, ctx
                                         where s.organization_id = ctx.org) + 25000 + n * 5000)
where stage = 'APPROVAL';
-- Lead-only valuations stay with nobody or the Executive.
update plan set owner = case when n % 2 = 0 then (select exe from ctx) end where booking_id is null;

do $shape$
declare
  row record;
  ist_today date := (now() at time zone 'Asia/Kolkata')::date;
  at_time timestamptz;
  inspected timestamptz;
  on_loan boolean;
  ctx_row record;
begin
  select * into ctx_row from ctx;
  for row in select * from plan loop
    perform app_private.ensure_exchange_inspection(row.id);
    perform app_private.ensure_exchange_papers(row.id);
    on_loan := row.n in (30, 31, 33, 35);
    at_time := case
      when row.n in (8, 9) then ((ist_today + time '11:00') + (row.n - 8) * interval '3 hours') at time zone 'Asia/Kolkata'
      when row.n in (10, 11) then ((ist_today + 1 + time '10:30') + (row.n - 10) * interval '4 hours') at time zone 'Asia/Kolkata'
      when row.n = 12 then (ist_today + 4 + time '12:00') at time zone 'Asia/Kolkata'
      when row.n = 13 then (ist_today - 1 + time '15:00') at time zone 'Asia/Kolkata'
      when row.stage in ('TO_PRICE', 'PRICED', 'APPROVAL', 'OFFERED', 'ACCEPTED', 'PICKED_UP')
        then (ist_today - (40 - row.n) / 3 - 2 + time '11:00') at time zone 'Asia/Kolkata'
    end;
    inspected := case when row.stage in ('TO_PRICE', 'PRICED', 'APPROVAL', 'OFFERED', 'ACCEPTED', 'PICKED_UP')
                      then at_time + interval '50 minutes' end;

    update public.exchange_cases case_row set
      assigned_user_id = row.owner,
      claimed_at = case when row.owner is not null then coalesce(case_row.claimed_at, case_row.created_at + interval '2 hours') end,
      status = case row.stage
        when 'NEW' then 'REQUESTED' when 'REQUESTED' then 'REQUESTED'
        when 'BOOKED' then 'INSPECTION_SCHEDULED' when 'TO_PRICE' then 'INSPECTION_SCHEDULED'
        when 'PRICED' then 'EVALUATED' when 'APPROVAL' then 'EVALUATED'
        else row.stage end,
      inspection_at = at_time,
      inspection_place = case when at_time is null then null
                              when row.n % 3 = 0 then 'CUSTOMER_LOCATION' else 'SHOWROOM' end,
      inspection_address = case when at_time is not null and row.n % 3 = 0
                                then (array['14th Cross, Indiranagar, Bengaluru', 'Prestige Shantiniketan, Whitefield',
                                            'HSR Layout Sector 2, near BDA complex'])[1 + row.n % 3] end,
      inspected_at = inspected,
      inspected_by = case when inspected is not null then coalesce(row.owner, ctx_row.mgr) end,
      condition_grade = case when inspected is not null then (array['GOOD', 'GOOD', 'EXCELLENT', 'AVERAGE'])[1 + row.n % 4] end,
      inspection_note = case when inspected is not null then (array[
        'Minor scratches on the rear bumper; tyres good for another 15,000 km.',
        'Clean car, full service history at the authorised workshop.',
        'Left door repainted; AC cooling slightly weak.',
        'Front tyres due; small dent on the boot lid.'])[1 + row.n % 4] end,
      rc_verified = case when inspected is not null then true end,
      insurance_type = case when inspected is not null then (array['COMPREHENSIVE', 'ZERO_DEP', 'THIRD_PARTY'])[1 + row.n % 3] end,
      insurance_valid_until = case when inspected is not null then ist_today + (row.n * 11 % 300) end,
      insurance_claims = case when inspected is not null then row.n % 4 = 0 end,
      hypothecated = case when inspected is not null then on_loan end,
      loan_bank = case when inspected is not null and on_loan then (array['HDFC Bank', 'ICICI Bank', 'SBI'])[1 + row.n % 3] end,
      loan_outstanding = case when inspected is not null and on_loan then 120000 + row.n * 4000 end,
      challan_amount = case when inspected is not null then (array[0, 0, 500, 0, 1500])[1 + row.n % 5] end,
      market_value = case when row.stage in ('PRICED', 'APPROVAL', 'OFFERED', 'ACCEPTED', 'PICKED_UP') then row.price + 60000 end,
      refurbishment_estimate = case when row.stage in ('PRICED', 'APPROVAL', 'OFFERED', 'ACCEPTED', 'PICKED_UP') then 15000 + row.n % 4 * 5000 end,
      proposed_value = case when row.stage in ('PRICED', 'APPROVAL', 'OFFERED', 'ACCEPTED', 'PICKED_UP') then row.price end,
      proposed_at = case when row.stage in ('PRICED', 'APPROVAL', 'OFFERED', 'ACCEPTED', 'PICKED_UP') then inspected + interval '1 day' end,
      proposed_by = case when row.stage in ('PRICED', 'APPROVAL', 'OFFERED', 'ACCEPTED', 'PICKED_UP') then coalesce(row.owner, ctx_row.mgr) end,
      offer_approval = case when row.stage = 'APPROVAL' then 'PENDING' else 'NOT_NEEDED' end,
      approval_requested_at = case when row.stage = 'APPROVAL' then inspected + interval '1 day' end,
      approval_note = case when row.stage = 'APPROVAL' then 'One owner, low km and strong demand for this model; customer has a better offer from a used-car dealer.' end,
      offered_value = case when row.stage in ('OFFERED', 'ACCEPTED', 'PICKED_UP') then row.price end,
      offered_at = case when row.stage in ('OFFERED', 'ACCEPTED', 'PICKED_UP') then inspected + interval '2 days' end,
      offer_valid_until = case
        when row.n between 21 and 23 then ist_today + 5
        when row.n in (24, 25) then ist_today + 1
        when row.n = 26 then ist_today - 1
        when row.stage in ('ACCEPTED', 'PICKED_UP') then ist_today + 3 end,
      offer_count = case when row.stage in ('OFFERED', 'ACCEPTED', 'PICKED_UP') then 1 else 0 end,
      customer_informed_at = case when row.stage in ('OFFERED', 'ACCEPTED', 'PICKED_UP') then inspected + interval '2 days 1 hour' end,
      informed_channel = case when row.stage in ('OFFERED', 'ACCEPTED', 'PICKED_UP') then (array['CALL', 'WHATSAPP', 'IN_PERSON'])[1 + row.n % 3] end,
      accepted_value = case when row.stage in ('ACCEPTED', 'PICKED_UP') then row.price end,
      decided_at = case when row.stage in ('ACCEPTED', 'PICKED_UP') then inspected + interval '3 days' end,
      decided_by = case when row.stage in ('ACCEPTED', 'PICKED_UP') then ctx_row.sc end,
      rejection_reason = null,
      next_followup_at = case when row.n in (5, 21) then now() + interval '1 day' end,
      followup_note = case when row.n = 5 then 'Customer will share a convenient inspection time after 6 pm'
                           when row.n = 21 then 'Customer comparing with a used-car dealer offer' end,
      priority = case when row.n in (13, 24) then 'HIGH' else case_row.priority end,
      last_activity_at = now() - (row.n || ' hours')::interval,
      updated_at = now() - (row.n || ' hours')::interval,
      version = case_row.version + 1
    where case_row.id = row.id;

    -- Inspection points for the inspected cars: mostly good, a few to note.
    if inspected is not null then
      update public.exchange_inspection_items item_row set
        grade = case
          when (abs(hashtext(item_row.code || row.n::text)) % 11) = 0 then 'POOR'
          when (abs(hashtext(item_row.code || row.n::text)) % 5) = 0 then 'AVERAGE'
          else 'GOOD' end,
        note = case
          when (abs(hashtext(item_row.code || row.n::text)) % 11) = 0 then 'Needs replacement before resale'
          when (abs(hashtext(item_row.code || row.n::text)) % 5) = 0 then 'Wear consistent with age' end,
        updated_by = coalesce(row.owner, ctx_row.mgr), updated_at = inspected
      where item_row.exchange_case_id = row.id;
    end if;

    -- Papers: half in for 27-29, every pickup paper in from 30 on.
    if row.stage in ('ACCEPTED', 'PICKED_UP') then
      update public.exchange_paper_items paper_row set
        received = case
          when paper_row.loan_only and not on_loan then false
          when paper_row.needed_for = 'PICKUP' and (row.n >= 30 or paper_row.sort_order % 2 = 0) then true
          when paper_row.needed_for = 'TRANSFER' and row.stage = 'PICKED_UP' and not paper_row.optional then true
          else false end,
        not_applicable = paper_row.code = 'FORM_28' and row.stage = 'PICKED_UP',
        received_at = now() - interval '1 day', received_by = coalesce(row.owner, ctx_row.mgr),
        version = paper_row.version + 1, updated_at = now() - interval '1 day'
      where paper_row.exchange_case_id = row.id;
    end if;
  end loop;
end;
$shape$;

-- Taken in: the credit on the booking (agreed price less any loan paid off), the RC filed for two.
create temp table taken on commit drop as
select plan.n, case_row.id, case_row.organization_id, booking_row.branch_id, booking_row.id as booking_id,
  case_row.case_number, case_row.accepted_value as agreed,
  coalesce(case_row.loan_outstanding, 0) as payoff, gen_random_uuid() as payment_id,
  (now() at time zone 'Asia/Kolkata')::date - (plan.n - 30) as picked_on
from plan
join public.exchange_cases case_row on case_row.id = plan.id
join public.bookings booking_row on booking_row.id = case_row.booking_id
where plan.stage = 'PICKED_UP';

insert into public.booking_payments (id, organization_id, branch_id, booking_id, amount, payment_mode, reference,
  notes, received_at, received_by, request_id)
select taken.payment_id, taken.organization_id, taken.branch_id, taken.booking_id,
  greatest(taken.agreed - taken.payoff, 0), 'EXCHANGE', 'DEMO-EXC-' || taken.case_number,
  'Old car taken in' || case when taken.payoff > 0 then ' · less loan payoff' else '' end,
  (taken.picked_on + time '12:00') at time zone 'Asia/Kolkata', ctx.mgr, gen_random_uuid()
from taken, ctx;

update public.exchange_cases case_row set
  status = 'PICKED_UP',
  picked_up_at = (taken.picked_on + time '12:00') at time zone 'Asia/Kolkata',
  picked_up_by = coalesce(case_row.assigned_user_id, (select mgr from ctx)),
  pickup_odometer_km = coalesce(case_row.odometer_km, 40000) + 120,
  loan_payoff_amount = nullif(taken.payoff, 0),
  loan_payoff_bank = case when taken.payoff > 0 then case_row.loan_bank end,
  loan_payoff_at = case when taken.payoff > 0 then taken.picked_on end,
  credit_amount = greatest(taken.agreed - taken.payoff, 0),
  shortfall_amount = nullif(greatest(taken.payoff - taken.agreed, 0), 0),
  credit_payment_id = taken.payment_id,
  rc_transfer_submitted_on = case when taken.n in (33, 34) then taken.picked_on + 2 end,
  rc_transfer_office = case when taken.n in (33, 34) then 'KA-03 Indiranagar RTO' end
from taken
where case_row.id = taken.id;

-- A timeline for each shaped case.
insert into public.exchange_case_events (organization_id, exchange_case_id, event, from_status, to_status, actor_id,
  note, metadata, created_at)
select case_row.organization_id, case_row.id, step.event, step.from_status, step.to_status, step.actor, step.note,
  jsonb_build_object('demo_seed_added', true), step.at
from plan
join public.exchange_cases case_row on case_row.id = plan.id
cross join ctx
cross join lateral (values
  ('opened', null, 'REQUESTED', coalesce(case_row.requested_by, ctx.sc),
   'Valuation asked' || coalesce(' · customer expects ₹' || to_char(case_row.customer_expected_value, 'FM99,99,99,990'), ''),
   case_row.created_at),
  ('taken', 'REQUESTED', 'REQUESTED', case_row.assigned_user_id, null::text, case_row.claimed_at),
  ('inspection_booked', 'REQUESTED', 'INSPECTION_SCHEDULED', case_row.assigned_user_id,
   'Inspection ' || to_char(case_row.inspection_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI'),
   least(case_row.inspection_at - interval '1 day', now() - interval '3 hours')),
  ('inspected', 'INSPECTION_SCHEDULED', 'INSPECTION_SCHEDULED', case_row.inspected_by, case_row.inspection_note, case_row.inspected_at),
  ('price_proposed', 'INSPECTION_SCHEDULED', 'EVALUATED', case_row.proposed_by,
   '₹' || to_char(case_row.proposed_value, 'FM99,99,99,990') || case when case_row.offer_approval = 'PENDING' then ' · sent for approval' else '' end,
   case_row.proposed_at),
  ('offered', 'EVALUATED', 'OFFERED', case_row.assigned_user_id,
   '₹' || to_char(case_row.offered_value, 'FM99,99,99,990') || ' valid till ' || to_char(case_row.offer_valid_until, 'DD Mon'),
   case_row.offered_at),
  ('accepted', 'OFFERED', 'ACCEPTED', case_row.decided_by, null, case_row.decided_at),
  ('picked_up', 'ACCEPTED', 'PICKED_UP', case_row.picked_up_by,
   '₹' || to_char(case_row.credit_amount, 'FM99,99,99,990') || ' credited to the booking', case_row.picked_up_at),
  ('transfer_submitted', 'PICKED_UP', 'PICKED_UP', case_row.picked_up_by,
   'Filed at ' || case_row.rc_transfer_office, case_row.rc_transfer_submitted_on::timestamptz + interval '11 hours')
) as step(event, from_status, to_status, actor, note, at)
where step.at is not null and step.at <= now()
  and (step.event <> 'taken' or case_row.assigned_user_id is not null)
  and (step.event <> 'inspection_booked' or case_row.inspection_at is not null);

do $report$
begin
  raise notice 'Exchange demo seeded: % open cases shaped, % added before booking, % taken in',
    (select count(*) from plan), (select count(*) from added), (select count(*) from taken);
end;
$report$;

commit;
