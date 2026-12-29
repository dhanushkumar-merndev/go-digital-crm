-- Exchange desk end-to-end flows against the local database, as the real demo users, inside one
-- transaction that is rolled back (nothing is kept). Needs the demo organization
-- "Go Digital Demo Motors (Test Only)".
--
--   npm run test:exchange:sql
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
create function pg_temp.act_as(user_id uuid, session_id uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', session_id)::text, true);
$$;
create function pg_temp.v(case_id uuid) returns bigint language sql as $$
  select version from public.exchange_cases where id = case_id;
$$;
-- The case as it is now (a subquery in the statement that changed it would still see the old row).
create function pg_temp.c(case_id uuid) returns setof public.exchange_cases language sql as $$
  select * from public.exchange_cases where id = case_id;
$$;
create function pg_temp.credits(booking uuid) returns bigint language sql as $$
  select count(*) from public.booking_payments where booking_id = booking and payment_mode = 'EXCHANGE' and deleted_at is null;
$$;
create function pg_temp.status(case_id uuid) returns text language sql as $$
  select status from public.exchange_cases where id = case_id;
$$;
-- Every inspection point graded Good.
create function pg_temp.all_good(case_id uuid) returns jsonb language sql as $$
  select jsonb_agg(jsonb_build_object('code', code, 'grade', 'GOOD'))
  from public.exchange_inspection_items where exchange_case_id = case_id;
$$;
-- Papers of one stage (PICKUP, or every paper for TRANSFER) marked received.
create function pg_temp.papers(case_id uuid, stage text) returns jsonb language sql as $$
  select jsonb_agg(jsonb_build_object('id', id, 'state', 'RECEIVED'))
  from public.exchange_paper_items
  where exchange_case_id = case_id and (stage = 'TRANSFER' or needed_for = 'PICKUP');
$$;
-- A file uploaded for the case (what presign + finalize write).
create function pg_temp.case_file(case_id uuid, actor uuid) returns uuid language sql as $$
  insert into public.object_files (organization_id, branch_id, resource_type, resource_id, bucket, object_key,
    mime_type, size_bytes, checksum, uploaded_by, original_file_name)
  select organization_id, branch_id, 'exchange_case', id, 'test', 'exchange/' || id || '/' || gen_random_uuid(),
    'application/pdf', 1000, 'test', actor, 'rc.pdf'
  from public.exchange_cases where id = case_id
  returning id;
$$;
-- A confirmed booking on a lead, as Sales makes it.
create function pg_temp.book(target_lead uuid, number text, exchange boolean) returns uuid language sql as $$
  insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, assigned_user_id,
    booking_number, status, booking_amount, total_value, finance_required, exchange_required,
    expected_delivery_date, variant_id, color)
  select l.organization_id, l.branch_id, l.team_id, l.customer_id, l.id, l.assigned_user_id, number, 'CONFIRMED',
    25000, 1400000, false, exchange, current_date + 10,
    (select variant_id from public.bookings where variant_id is not null and organization_id = l.organization_id limit 1),
    'White'
  from public.leads l where l.id = target_lead
  returning id;
$$;

create temp table ctx as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.profiles where email = 'exchange-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'exchange-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'sales-consultant@demo.go-digital.invalid') as sc,
  (select id from public.profiles where email = 'finance-executive@demo.go-digital.invalid') as fin,
  (select id from public.profiles where email = 'exchange-manager@sapphire.demo.go-digital.invalid') as other,
  (select id from public.profiles where email = 'delivery-manager@demo.go-digital.invalid') as dlv
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx where org is not null and demo is not null and mgr is not null
  and exe is not null and sc is not null and fin is not null and other is not null and dlv is not null) = 1,
  'demo organization, branch and people exist');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-00000000e001'::uuid, mgr, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e002'::uuid, exe, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e003'::uuid, sc, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e004'::uuid, fin, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e006'::uuid, other, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e007'::uuid, dlv, now(), now(), 'aal2'::auth.aal_level from ctx;
select mgr as mgr, exe as exe, sc as sc, fin as fin, other as other, dlv as dlv, org as org, demo as demo from ctx \gset

-- Three of the consultant's open leads with a customer, no booking and no exchange yet.
create temp table test_leads as
select l.id, row_number() over (order by l.created_at desc) as n
from public.leads l, ctx
where l.organization_id = ctx.org and l.assigned_user_id = ctx.sc and l.branch_id = ctx.demo
  and l.customer_id is not null and l.lifecycle_status not in ('Lost') and l.deleted_at is null
  and not exists (select 1 from public.bookings b where b.lead_id = l.id)
  and not exists (select 1 from public.exchange_cases c where c.lead_id = l.id)
order by l.created_at desc limit 3;
select (select id from test_leads where n = 1) as lead1, (select id from test_leads where n = 2) as lead2,
  (select id from test_leads where n = 3) as lead3 \gset
select pg_temp.expect(:'lead3' <> '', 'three open leads to work with');

-- ------------------------------------------------------------------ grants and data
select pg_temp.expect(bool_and(has_function_privilege('authenticated', p.oid, 'execute')),
  'the app can call every Exchange desk function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname in ('get_exchange_case_page', 'get_exchange_case_detail',
  'get_exchange_assignees', 'get_exchange_evaluations', 'get_exchange_settings', 'get_exchange_dashboard',
  'get_sales_exchange_page', 'get_exchange_performance', 'get_booking_exchange', 'get_lead_exchange_value',
  'request_exchange_valuation', 'update_exchange_case_work', 'assign_exchange_cases', 'schedule_exchange_inspection',
  'save_exchange_inspection', 'propose_exchange_price', 'decide_exchange_approval', 'make_exchange_offer',
  'answer_exchange_offer', 'set_exchange_papers', 'complete_exchange_pickup', 'record_exchange_rc_transfer',
  'close_exchange_case', 'save_exchange_settings');
select pg_temp.expect(not bool_or(has_function_privilege('anon', p.oid, 'execute')),
  'signed-out callers cannot call any Exchange function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname like '%exchange%';
select pg_temp.expect(not has_function_privilege('authenticated', p.oid, 'execute'),
  'the old Sales exchange request is retired')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname = 'save_sales_exchange_request';
select pg_temp.expect(not bool_or(has_table_privilege('authenticated', c.oid, 'INSERT')
    or has_table_privilege('authenticated', c.oid, 'UPDATE') or has_table_privilege('authenticated', c.oid, 'DELETE')),
  'the app cannot write the Exchange tables directly')
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
  and c.relname in ('exchange_settings', 'exchange_inspection_items', 'exchange_paper_items', 'exchange_case_events');
select pg_temp.expect((select count(*) = 0 from public.exchange_cases
                       where status not in ('DRAFT', 'REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED',
                                            'ACCEPTED', 'PICKED_UP', 'COMPLETED', 'REJECTED', 'CANCELLED')),
  'every case is in a known status');
select pg_temp.expect((select count(*) = 0 from public.exchange_cases where case_number is null and deleted_at is null),
  'every case has a number');

-- ------------------------------------------------------------------ Sales asks from the lead
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000e003');
select pg_temp.expect_error(format('select public.request_exchange_valuation(%L, null, null, %L, 500000, null, gen_random_uuid())',
    :'lead1', '{"registration":"KA01EX1234","brand":"Hyundai"}'),
  'EXCHANGE_VEHICLE_DETAILS_REQUIRED', 'a new old car needs registration, make, model, year and km');
select '00000000-0000-4000-8000-0000000ee101' as req1 \gset
select (public.request_exchange_valuation(:'lead1', null, null,
  '{"registration":"ka01 ex 1234","brand":"Hyundai","model":"i20","variant":"Asta","model_year":2019,
    "fuel_type":"Petrol","transmission":"Manual","odometer_km":42000,"ownership":"First","colour":"Red"}',
  500000, 'Customer wants to upgrade', :'req1') ->> 'id') as case1 \gset
select pg_temp.expect((select status = 'REQUESTED' and assigned_user_id is null and booking_id is null
                         and lead_id = :'lead1' and requested_by = :'sc' and case_number like 'EX-%'
                         and transmission = 'MANUAL'
                       from pg_temp.c(:'case1')),
  'Sales asks for a valuation from the lead: Requested, unassigned, numbered');
select pg_temp.expect((select exchange_required and expected_exchange_value = 500000 and exchange_vehicle_id is not null
                       from public.lead_requirements where lead_id = :'lead1'),
  'the lead now records the exchange and the old car');
select pg_temp.expect((select registration = 'KA01 EX 1234' from public.customer_vehicles v
                       join public.exchange_cases c on c.vehicle_id = v.id where c.id = :'case1'),
  'the old car is saved on the customer');
select pg_temp.expect((select count(*) = 30 from public.exchange_inspection_items where exchange_case_id = :'case1')
  and (select count(*) = 13 from public.exchange_paper_items where exchange_case_id = :'case1'),
  'the 30-point inspection and 13 papers are written');
select pg_temp.expect((public.request_exchange_valuation(:'lead1', null, null, '{}', null, null, :'req1') ->> 'replayed')::boolean,
  'the same request again returns the same case');
select pg_temp.expect_error(format('select public.request_exchange_valuation(%L, null, %L, null, null, null, gen_random_uuid())',
    :'lead1', (select vehicle_id from pg_temp.c(:'case1'))),
  'EXCHANGE_ALREADY_OPEN', 'a second valuation on the same lead is refused');
select pg_temp.expect((public.get_sales_exchange_page('OPEN') ->> 'total')::int >= 1,
  'Sales sees it in their exchange requests');
select pg_temp.expect_error('select public.get_exchange_case_page()', 'EXCHANGE_PERMISSION_REQUIRED',
  'Sales cannot open the Exchange desk');
select pg_temp.expect(public.get_exchange_case_detail(:'case1') -> 'case' ->> 'market_value' is null,
  'Sales does not see the desk''s internal valuation');
select pg_temp.expect_error(format('select public.update_operational_case(%L, %L, 1, %L, %L, %L, gen_random_uuid())',
  'EXCHANGE', :'case1', 'CANCELLED', '{}', 'x'), 'USE_EXCHANGE_DESK', 'the old operations desk is blocked for Exchange');
select pg_temp.act_as(:'fin', '00000000-0000-4000-8000-00000000e004');
select pg_temp.expect_error(format('select public.get_exchange_case_detail(%L)', :'case1'),
  'EXCHANGE_PERMISSION_REQUIRED', 'another desk cannot read Exchange cases');
-- With Exchange on there too, or the module switch refuses first.
update public.organization_module_entitlements e set enabled = true from public.modules m, public.profiles p
where m.id = e.module_id and m.module_key = 'exchange' and p.id = :'other' and e.organization_id = p.organization_id;
select pg_temp.act_as(:'other', '00000000-0000-4000-8000-00000000e006');
select pg_temp.expect_error(format('select public.get_exchange_case_detail(%L)', :'case1'),
  'EXCHANGE_CASE_NOT_FOUND', 'another dealership cannot read the case');

-- ------------------------------------------------------------------ the executive takes it and inspects
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect((public.get_exchange_case_page('UNASSIGNED', null, null, null,
    (select case_number from pg_temp.c(:'case1'))) ->> 'total')::int = 1,
  'executive sees it in Not taken');
select pg_temp.expect((select bool_and(jsonb_typeof(value) = 'boolean')
    from jsonb_each(public.get_exchange_case_detail(:'case1') -> 'permissions'))
  and (public.get_exchange_case_detail(:'case1') #>> '{permissions,can_take}')::boolean,
  'every permission is true or false, never null');
select pg_temp.expect_error(format('select public.schedule_exchange_inspection(%L, %s, now() + interval ''1 day'', %L)',
    :'case1', pg_temp.v(:'case1'), 'SHOWROOM'), 'EXCHANGE_CASE_NOT_YOURS', 'executive cannot work it before taking it');
select pg_temp.expect_error(format('select public.update_exchange_case_work(%L, %s, %L, null, %L)', :'case1',
  pg_temp.v(:'case1'), 'ASSIGN', :'exe'), 'EXCHANGE_LEAD_REQUIRED', 'executive cannot assign');
select pg_temp.expect_error(format('select public.update_exchange_case_work(%L, 99, %L)', :'case1', 'TAKE'),
  'EXCHANGE_CASE_VERSION_CONFLICT', 'a stale version is refused');
select pg_temp.expect((public.update_exchange_case_work(:'case1', pg_temp.v(:'case1'), 'TAKE') ->> 'assigned_user_id')::uuid = :'exe',
  'executive takes the case');
select pg_temp.expect_error(format('select public.schedule_exchange_inspection(%L, %s, now() + interval ''1 day'', %L)',
    :'case1', pg_temp.v(:'case1'), 'CUSTOMER_LOCATION'), 'INVALID_EXCHANGE_INSPECTION',
  'an inspection at the customer''s place needs the address');
select pg_temp.expect((public.schedule_exchange_inspection(:'case1', pg_temp.v(:'case1'), now() + interval '1 day',
    'CUSTOMER_LOCATION', '12 MG Road, Bengaluru') ->> 'status') = 'INSPECTION_SCHEDULED',
  'executive books the inspection at the customer''s home');
select pg_temp.expect((public.get_exchange_evaluations() -> 'booked') @> jsonb_build_array(jsonb_build_object('id', :'case1')),
  'it shows on the inspection calendar');
select pg_temp.expect((public.save_exchange_inspection(:'case1', pg_temp.v(:'case1'),
    jsonb_build_object('items', jsonb_build_array(jsonb_build_object('code', 'REPAINT', 'grade', 'AVERAGE',
      'note', 'Rear bumper repainted')))) ->> 'status') = 'INSPECTION_SCHEDULED',
  'a half-done inspection is saved as a draft');
select pg_temp.expect_error(format('select public.save_exchange_inspection(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
    '{"complete": true}'), 'EXCHANGE_INSPECTION_INCOMPLETE', 'the inspection cannot be completed with points ungraded');
select pg_temp.expect_error(format('select public.save_exchange_inspection(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
    jsonb_build_object('items', pg_temp.all_good(:'case1'), 'condition_grade', 'GOOD', 'complete', true,
      'checks', jsonb_build_object('rc_verified', true, 'insurance_type', 'COMPREHENSIVE', 'hypothecated', true))),
  'EXCHANGE_LOAN_DETAILS_REQUIRED', 'a car on loan needs the bank and the amount outstanding');
select pg_temp.expect_error(format('select public.propose_exchange_price(%L, %s, 500000, 20000, 450000)', :'case1',
    pg_temp.v(:'case1')), 'EXCHANGE_NOT_INSPECTED', 'no price before the inspection is done');
select pg_temp.expect((public.save_exchange_inspection(:'case1', pg_temp.v(:'case1'),
    jsonb_build_object('items', pg_temp.all_good(:'case1'), 'condition_grade', 'GOOD', 'note', 'Clean car',
      'vehicle', jsonb_build_object('odometer_km', 42150, 'owners_count', 1),
      'checks', jsonb_build_object('rc_verified', true, 'insurance_type', 'COMPREHENSIVE',
        'insurance_valid_until', current_date + 200, 'insurance_claims', false, 'hypothecated', true,
        'loan_bank', 'HDFC Bank', 'loan_outstanding', 150000, 'challan_amount', 0),
      'complete', true)) ->> 'status') = 'INSPECTION_SCHEDULED'
  and (select inspected_at is not null and inspected_by = :'exe' and odometer_km = 42150 and hypothecated
       from pg_temp.c(:'case1')),
  'executive completes the inspection with the loan details');

-- ------------------------------------------------------------------ price above the limit: Manager approves
select pg_temp.expect((public.propose_exchange_price(:'case1', pg_temp.v(:'case1'), 520000, 30000, 460000,
    'Good demand for i20') ->> 'offer_approval') = 'PENDING',
  'a price above the approval limit waits for the Manager');
select pg_temp.expect(pg_temp.status(:'case1') = 'EVALUATED', 'the case is Evaluated');
select pg_temp.expect_error(format('select public.make_exchange_offer(%L, %s)', :'case1', pg_temp.v(:'case1')),
  'EXCHANGE_AWAITING_APPROVAL', 'no offer while the price waits for approval');
select pg_temp.expect_error(format('select public.decide_exchange_approval(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
  'APPROVE'), 'EXCHANGE_LEAD_REQUIRED', 'the executive cannot approve their own price');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect((public.get_exchange_case_page('APPROVAL') ->> 'total')::int >= 1,
  'the Manager sees it under Approval');
select pg_temp.expect((select count(*) = 1 from public.notifications where user_id = :'mgr'
                         and resource_id = :'case1' and event_type = 'exchange.approval_needed'),
  'the Manager was told about the approval');
select pg_temp.expect_error(format('select public.decide_exchange_approval(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
  'RETURN'), 'INVALID_EXCHANGE_APPROVAL', 'sending a price back needs a note');
select pg_temp.expect((public.decide_exchange_approval(:'case1', pg_temp.v(:'case1'), 'APPROVE', 440000,
    'Approve at 4.4') ->> 'offer_approval') = 'APPROVED'
  and (select proposed_value = 440000 from pg_temp.c(:'case1')),
  'the Manager approves at a lower price');

-- ------------------------------------------------------------------ offer and answer
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect_error(format('select public.make_exchange_offer(%L, %s, 450000)', :'case1', pg_temp.v(:'case1')),
  'EXCHANGE_OFFER_NEEDS_APPROVAL', 'the executive cannot offer more than the approved price');
select pg_temp.expect((public.make_exchange_offer(:'case1', pg_temp.v(:'case1'), null, null, 'CALL') ->> 'status') = 'OFFERED'
  and (select offered_value = 440000 and offer_valid_until = current_date + 7 and offer_count = 1
         and customer_informed_at is not null
       from pg_temp.c(:'case1')),
  'executive offers the approved price, valid for 7 days, customer told by call');
select pg_temp.expect((select count(*) >= 1 from public.notifications where user_id = :'sc' and resource_id = :'case1'
                         and event_type = 'exchange.offered'),
  'the consultant is told the offer is ready');
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000e003');
select pg_temp.expect((public.get_lead_exchange_value(:'lead1') ->> 'value')::numeric = 440000
  and not (public.get_lead_exchange_value(:'lead1') ->> 'agreed')::boolean,
  'the quotation can read the offered value');
select pg_temp.expect_error(format('select public.answer_exchange_offer(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
  'REJECT'), 'INVALID_EXCHANGE_ANSWER', 'declining needs a reason');
select pg_temp.expect((public.answer_exchange_offer(:'case1', pg_temp.v(:'case1'), 'ACCEPT') ->> 'status') = 'ACCEPTED'
  and (select accepted_value = 440000 and decided_by = :'sc' from pg_temp.c(:'case1')),
  'Sales records that the customer accepted');
select pg_temp.expect((select count(*) >= 1 from public.notifications where user_id = :'exe' and resource_id = :'case1'
                         and event_type = 'exchange.accepted'),
  'the executive is told to plan the pickup');
select pg_temp.expect((public.get_lead_exchange_value(:'lead1') ->> 'agreed')::boolean,
  'the quotation now reads the agreed value');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect_error(format('select public.complete_exchange_pickup(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
    '{"odometer_km": 42300, "condition_same": true}'), 'EXCHANGE_NEEDS_BOOKING', 'the old car is not taken in before a booking');

-- ------------------------------------------------------------------ the booking takes the case
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000e003');
select pg_temp.book(:'lead1', 'BK-EXTEST-1', false) as booking1 \gset
select pg_temp.expect((select booking_id = :'booking1' and status = 'ACCEPTED' from pg_temp.c(:'case1'))
  and (select exchange_required from public.bookings where id = :'booking1'),
  'booking the lead moves the accepted exchange onto the booking');
select pg_temp.expect((public.get_booking_exchange(:'booking1') -> 0 ->> 'agreed_value')::numeric = 440000,
  'Sales sees the exchange on the booking');
select pg_temp.expect((app_private.booking_exchange_pending(:'booking1') ->> 'net')::numeric = 290000,
  'Delivery expects 4,40,000 less the 1,50,000 loan from the old car');
select pg_temp.expect((app_private.delivery_payment_position(c) ->> 'exchange_pending')::numeric = 290000
  and (app_private.delivery_payment_position(c) ->> 'due_now')::numeric
      = greatest((app_private.delivery_payment_position(c) ->> 'balance')::numeric - 290000, 0),
  'Delivery''s payment check counts the expected exchange')
from public.delivery_cases c where c.booking_id = :'booking1';

-- ------------------------------------------------------------------ pickup
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect_error(format('select public.complete_exchange_pickup(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
    '{"odometer_km": 42300}'), 'EXCHANGE_RECHECK_FAILED', 'pickup needs the re-check confirmed');
select pg_temp.expect_error(format('select public.complete_exchange_pickup(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
    '{"odometer_km": 40000, "condition_same": true}'), 'EXCHANGE_ODOMETER_BELOW_INSPECTION',
  'the km cannot be lower than at the inspection');
select pg_temp.expect_error(format('select public.complete_exchange_pickup(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
    '{"odometer_km": 42300, "condition_same": true}'), 'EXCHANGE_PAPERS_MISSING', 'pickup needs the pickup papers');
select pg_temp.expect_error(format('select public.set_exchange_papers(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
    jsonb_build_array(jsonb_build_object('id', (select id from public.exchange_paper_items
      where exchange_case_id = :'case1' and code = 'RC_ORIGINAL'), 'state', 'NOT_NEEDED'))),
  'EXCHANGE_PAPER_REQUIRED', 'the original RC cannot be marked not needed');
select pg_temp.expect((public.set_exchange_papers(:'case1', pg_temp.v(:'case1'), pg_temp.papers(:'case1', 'PICKUP')) ->> 'status') = 'ACCEPTED',
  'executive marks the pickup papers received');
select pg_temp.expect_error(format('select public.complete_exchange_pickup(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
    '{"odometer_km": 42300, "condition_same": true}'), 'EXCHANGE_LOAN_PAYOFF_REQUIRED',
  'a car on loan needs the payoff recorded');
select pg_temp.expect((public.complete_exchange_pickup(:'case1', pg_temp.v(:'case1'), jsonb_build_object(
    'odometer_km', 42300, 'condition_same', true, 'loan_payoff_amount', 150000, 'loan_payoff_bank', 'HDFC Bank',
    'loan_payoff_at', current_date, 'request_id', '00000000-0000-4000-8000-0000000ee201')) ->> 'credit_amount')::numeric = 290000
  and pg_temp.status(:'case1') = 'PICKED_UP',
  'the old car is taken in: 2,90,000 credited');
select pg_temp.expect((select count(*) = 1 and sum(amount) = 290000 from public.booking_payments
                       where booking_id = :'booking1' and payment_mode = 'EXCHANGE' and deleted_at is null),
  'one EXCHANGE payment is on the booking');
select pg_temp.expect(app_private.booking_exchange_pending(:'booking1') is null,
  'Delivery no longer waits for the old car');
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000e003');
select pg_temp.expect_error(format('select public.void_booking_payment(%L, %L)',
    (select id from public.booking_payments where booking_id = :'booking1' and payment_mode = 'EXCHANGE'), 'mistake'),
  'EXCHANGE_CREDIT_FROM_EXCHANGE_DESK', 'Sales cannot delete the exchange credit');
select pg_temp.expect_error(format('select public.answer_exchange_offer(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
  'ACCEPT'), 'EXCHANGE_STEP_NOT_ALLOWED', 'the offer cannot be answered again after pickup');

-- ------------------------------------------------------------------ RC transfer: completed
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect_error(format('select public.record_exchange_rc_transfer(%L, %s, %L, current_date, %L)', :'case1',
    pg_temp.v(:'case1'), 'SUBMIT', 'KA-01 Koramangala'), 'EXCHANGE_PAPERS_MISSING',
  'the transfer is not filed without Form 35 and the bank NOC');
select pg_temp.expect((public.set_exchange_papers(:'case1', pg_temp.v(:'case1'), pg_temp.papers(:'case1', 'TRANSFER')) ->> 'status') = 'PICKED_UP',
  'the transfer papers come in');
select pg_temp.expect_error(format('select public.record_exchange_rc_transfer(%L, %s, %L, current_date)', :'case1',
    pg_temp.v(:'case1'), 'COMPLETE'), 'EXCHANGE_TRANSFER_NOT_FILED', 'not transferred before it is filed');
select pg_temp.expect((public.record_exchange_rc_transfer(:'case1', pg_temp.v(:'case1'), 'SUBMIT', current_date,
    'KA-01 Koramangala') ->> 'status') = 'PICKED_UP', 'the transfer is filed at the RTO');
select pg_temp.expect_error(format('select public.record_exchange_rc_transfer(%L, %s, %L, current_date)', :'case1',
    pg_temp.v(:'case1'), 'COMPLETE'), 'EXCHANGE_FILE_INVALID', 'completing needs the new RC uploaded');
select pg_temp.expect((public.record_exchange_rc_transfer(:'case1', pg_temp.v(:'case1'), 'COMPLETE', current_date, null,
    pg_temp.case_file(:'case1', :'exe')) ->> 'status') = 'COMPLETED'
  and (select sent_to_yard_at is not null and completed_at is not null from pg_temp.c(:'case1')),
  'the RC is in the dealer''s name: completed and sent to the yard');
select pg_temp.expect_error(format('select public.close_exchange_case(%L, %s, %L)', :'case1', pg_temp.v(:'case1'),
  'changed mind'), 'EXCHANGE_CASE_COMPLETED', 'a completed exchange cannot be cancelled');
select pg_temp.expect((select count(*) >= 10 from public.exchange_case_events where exchange_case_id = :'case1')
  and (select count(*) >= 8 from public.audit_logs where resource_id = :'case1' and action like 'exchange_case.%')
  and (select count(*) >= 6 from public.activities where metadata ->> 'exchange_case_id' = :'case1'),
  'every step is on the timeline, in the audit log and in the customer''s history');

-- ------------------------------------------------------------------ booking marked exchange: case opens itself
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000e003');
select pg_temp.book(:'lead2', 'BK-EXTEST-2', true) as booking2 \gset
select c.id as case2 from public.exchange_cases c where c.booking_id = :'booking2' \gset
select pg_temp.expect(pg_temp.status(:'case2') = 'REQUESTED',
  'a booking that needs an exchange opens a case by itself');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect((public.assign_exchange_cases(array[:'case2']::uuid[], :'exe', 'Please value') ->> 'assigned')::int = 1,
  'the Manager assigns it');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect((select count(*) = 1 from public.notifications where user_id = :'exe' and resource_id = :'case2'
                         and event_type = 'exchange.assigned'), 'the executive is told it is theirs');
select pg_temp.expect((public.schedule_exchange_inspection(:'case2', pg_temp.v(:'case2'), now(), 'SHOWROOM')
  ->> 'status') = 'INSPECTION_SCHEDULED', 'executive inspects it at the showroom now');
select pg_temp.expect((public.save_exchange_inspection(:'case2', pg_temp.v(:'case2'),
    jsonb_build_object('items', pg_temp.all_good(:'case2'), 'condition_grade', 'AVERAGE',
      'vehicle', jsonb_build_object('odometer_km', 80000),
      'checks', jsonb_build_object('rc_verified', true, 'insurance_type', 'THIRD_PARTY', 'hypothecated', false),
      'complete', true)) ->> 'status') = 'INSPECTION_SCHEDULED', 'a car with no loan is inspected');
select pg_temp.expect((public.propose_exchange_price(:'case2', pg_temp.v(:'case2'), 260000, 20000, 220000) ->> 'offer_approval') = 'NOT_NEEDED',
  'a price within the limit needs no approval');
select pg_temp.expect((public.make_exchange_offer(:'case2', pg_temp.v(:'case2'), 210000, current_date) ->> 'status') = 'OFFERED',
  'executive offers a little lower, valid today');
-- A day passes.
update public.exchange_cases set offer_valid_until = current_date - 1 where id = :'case2';
select pg_temp.expect_error(format('select public.answer_exchange_offer(%L, %s, %L)', :'case2', pg_temp.v(:'case2'),
  'ACCEPT'), 'EXCHANGE_OFFER_EXPIRED', 'an expired offer cannot be accepted');
select pg_temp.expect((public.get_exchange_case_page('ATTENTION') -> 'rows') @> jsonb_build_array(jsonb_build_object('id', :'case2')),
  'the expired offer needs action');
select pg_temp.expect((public.make_exchange_offer(:'case2', pg_temp.v(:'case2'), 215000, null, 'WHATSAPP',
    'Re-offered') ->> 'status') = 'OFFERED'
  and (select offer_count = 2 from pg_temp.c(:'case2')), 'executive re-offers');
select pg_temp.expect((public.answer_exchange_offer(:'case2', pg_temp.v(:'case2'), 'ACCEPT') ->> 'status') = 'ACCEPTED',
  'the executive records the customer accepted');
select pg_temp.expect((public.make_exchange_offer(:'case2', pg_temp.v(:'case2'), 200000, null, 'IN_PERSON',
    'Fresh scratch at pickup') ->> 'status') = 'OFFERED'
  and (select accepted_value is null from pg_temp.c(:'case2')),
  'a re-check at pickup lowers the offer and the customer answers again');
select pg_temp.expect((public.answer_exchange_offer(:'case2', pg_temp.v(:'case2'), 'ACCEPT') ->> 'status') = 'ACCEPTED',
  'the customer accepts the lower offer');
select pg_temp.expect((public.set_exchange_papers(:'case2', pg_temp.v(:'case2'), pg_temp.papers(:'case2', 'PICKUP'))
  ->> 'status') = 'ACCEPTED', 'the pickup papers come in');
select pg_temp.expect((public.complete_exchange_pickup(:'case2', pg_temp.v(:'case2'),
    '{"odometer_km": 80010, "condition_same": true}') ->> 'credit_amount')::numeric = 200000,
  'taken in with no loan: the full 2,00,000 is credited');
select pg_temp.expect_error(format('select public.close_exchange_case(%L, %s, %L)', :'case2', pg_temp.v(:'case2'),
  'Customer took the car back'), 'EXCHANGE_LEAD_REQUIRED', 'only the Manager cancels after pickup');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect((public.close_exchange_case(:'case2', pg_temp.v(:'case2'), 'Customer took the car back') ->> 'status') = 'CANCELLED'
  and pg_temp.credits(:'booking2') = 0,
  'the Manager cancels after pickup and the credit is taken off the booking');
select pg_temp.expect((public.update_exchange_case_work(:'case2', pg_temp.v(:'case2'), 'REOPEN', 'Customer changed mind') ->> 'status') = 'EVALUATED',
  'the Manager reopens a cancelled case at Ready to offer');

-- ------------------------------------------------------------------ declined, lost lead, cancelled booking
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000e003');
select (public.request_exchange_valuation(:'lead3', null, null,
  '{"registration":"KA05AB0001","brand":"Maruti Suzuki","model":"Swift","model_year":2017,"odometer_km":90000}',
  300000, null, gen_random_uuid()) ->> 'id') as case3 \gset
update public.leads set lifecycle_status = 'Lost' where id = :'lead3';
select pg_temp.expect(pg_temp.status(:'case3') = 'CANCELLED', 'a lost lead cancels its open valuation');
select pg_temp.expect((select status = 'CANCELLED' from pg_temp.c(:'case2')) is false,
  'the other case is untouched');
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000e003');
select public.transition_booking_status(:'booking2', (select version from public.bookings where id = :'booking2'),
  'CANCELLED', 'Customer cancelled', null, gen_random_uuid()) is not null as booking_cancelled \gset
select pg_temp.expect(pg_temp.status(:'case2') = 'CANCELLED', 'cancelling the booking cancels its open exchange');

-- ------------------------------------------------------------------ Delivery waits for the old car
-- A car that is ready to hand over, whose booking has an accepted exchange still to come in.
select c.id as ready_case, c.booking_id as ready_booking from public.delivery_cases c
where c.organization_id = :'org' and c.status = 'READY' and c.deleted_at is null
  and c.branch_id = (select a.scope_branch_id from public.user_role_assignments a where a.user_id = :'dlv' and a.active)
  and not exists (select 1 from public.exchange_cases e where e.booking_id = c.booking_id
                    and e.status not in ('CANCELLED', 'REJECTED', 'COMPLETED', 'PICKED_UP'))
order by c.id limit 1 \gset
insert into public.exchange_cases (organization_id, branch_id, booking_id, customer_id, status, accepted_value,
  offered_value, decided_at, created_by, requested_by)
select organization_id, branch_id, id, customer_id, 'ACCEPTED', 100000, 100000, now(), assigned_user_id, assigned_user_id
from public.bookings where id = :'ready_booking';
select pg_temp.act_as(:'dlv', '00000000-0000-4000-8000-00000000e007');
select pg_temp.expect_error(format('select public.complete_delivery_handover(%L, %s, %L)', :'ready_case',
    (select version from public.delivery_cases where id = :'ready_case'),
    jsonb_build_object('odometer_km', 12, 'fuel_level', 'HALF', 'keys_handed', 2, 'walkaround_done', true,
      'handed_documents', jsonb_build_array('INVOICE', 'INSURANCE_POLICY', 'RC_OR_TR'),
      'photo_file_ids', jsonb_build_array(gen_random_uuid()), 'signature_file_id', gen_random_uuid())),
  'DELIVERY_NEEDS_EXCHANGE_CAR', 'Delivery cannot hand over the new car before the old one is taken in');
select pg_temp.expect((select (app_private.delivery_readiness(c) -> 'lines') @? '$[*] ? (@.detail like_regex "Old car")'
                       from public.delivery_cases c where c.id = :'ready_case')
  or (select (app_private.delivery_payment_position(c) ->> 'exchange_pending')::numeric = 0
      from public.delivery_cases c where c.id = :'ready_case'),
  'the Delivery readiness says the old car covers part of the balance');

-- ------------------------------------------------------------------ reads, reports, settings
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect((public.get_exchange_performance() -> 'kpis' ->> 'picked_up')::int >= 2
  and (public.get_exchange_performance() -> 'people') = 'null'::jsonb,
  'executive''s own performance counts their pickups and shows no one else');
select pg_temp.expect_error(format('select public.get_exchange_performance(null, null, %L)', :'mgr'),
  'EXCHANGE_LEAD_REQUIRED', 'executive cannot read another person''s performance');
select pg_temp.expect((public.get_exchange_dashboard() -> 'kpis') is not null, 'the dashboard reads');
select pg_temp.expect_error('select public.save_exchange_settings(null, ''{"approval_limit": 1, "offer_valid_days": 3}'')',
  'EXCHANGE_LEAD_REQUIRED', 'executive cannot change settings');
select pg_temp.expect((public.request_report_export('EXCHANGE_REGISTER') ->> 'id') is not null,
  'executive downloads the exchange register');
select pg_temp.expect_error('select public.request_report_export(''EXCHANGE_APPROVALS'')',
  'REPORT_EXPORT_PERMISSION_REQUIRED', 'only the Manager downloads the approvals report');
select pg_temp.expect(jsonb_array_length(app_private.exchange_report_rows(r)) >= 1
  and (app_private.exchange_report_rows(r) @> jsonb_build_array(jsonb_build_object(
        'case', (select case_number from pg_temp.c(:'case1')), 'credit', 290000))),
  'the register lists the completed exchange with its credit')
from public.report_exports r where r.report_key = 'EXCHANGE_REGISTER' and r.requested_by = :'exe'
order by r.created_at desc limit 1;
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect(jsonb_array_length(public.get_exchange_performance() -> 'people') >= 1,
  'the Manager sees each person');
select pg_temp.expect((public.save_exchange_settings((public.get_exchange_settings() ->> 'version')::bigint,
    '{"approval_limit": 400000, "offer_valid_days": 5, "disabled_points": []}') ->> 'approval_limit')::numeric = 400000,
  'the Manager changes the approval limit');
select pg_temp.expect((public.request_report_export('EXCHANGE_APPROVALS') ->> 'id') is not null,
  'the Manager downloads the approvals report');
select pg_temp.expect(app_private.exchange_report_rows(r) @> jsonb_build_array(jsonb_build_object(
    'case', (select case_number from pg_temp.c(:'case1')), 'decision', 'Approved')),
  'the approvals report shows the approved price')
from public.report_exports r where r.report_key = 'EXCHANGE_APPROVALS' and r.requested_by = :'mgr'
order by r.created_at desc limit 1;

rollback;
