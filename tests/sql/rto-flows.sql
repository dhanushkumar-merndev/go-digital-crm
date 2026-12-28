-- RTO desk end-to-end flows against the local database, as the real demo users, inside one
-- transaction that is rolled back (nothing is kept). Needs the demo organization
-- "Go Digital Demo Motors (Test Only)".
--
--   npm run test:rto:sql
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
  select version from public.rto_cases where id = case_id;
$$;
create function pg_temp.row(case_id uuid) returns public.rto_cases language sql as $$
  select r from public.rto_cases r where r.id = case_id;
$$;

create temp table ctx as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.profiles where email = 'rto-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'rto-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'sales-consultant@demo.go-digital.invalid') as sc,
  (select id from public.profiles where email = 'finance-executive@demo.go-digital.invalid') as fin,
  (select id from public.profiles where email = 'delivery-manager@demo.go-digital.invalid') as dlv,
  (select id from public.profiles where email = 'rto-manager@sapphire.demo.go-digital.invalid') as other
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx where org is not null and demo is not null and mgr is not null
  and exe is not null and sc is not null and fin is not null and dlv is not null and other is not null) = 1,
  'demo organization, branch and people exist');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-00000000f001'::uuid, mgr, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000f002'::uuid, exe, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000f003'::uuid, sc, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000f004'::uuid, fin, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000f005'::uuid, dlv, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000f006'::uuid, other, now(), now(), 'aal2'::auth.aal_level from ctx;
select mgr as mgr, exe as exe, sc as sc, fin as fin, dlv as dlv, other as other, org as org, demo as demo from ctx \gset

select pg_temp.expect(bool_and(has_function_privilege('authenticated', p.oid, 'execute')),
  'the app can call every RTO function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname like '%rto%';
select pg_temp.expect(not bool_or(has_function_privilege('anon', p.oid, 'execute')),
  'signed-out callers cannot call any RTO function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname like '%rto%';
select pg_temp.expect(not bool_or(has_table_privilege('authenticated', c.oid, 'SELECT')
    or has_table_privilege('authenticated', c.oid, 'INSERT') or has_table_privilege('authenticated', c.oid, 'UPDATE')),
  'the app cannot read or write the new RTO tables directly (money stays private)')
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
  and c.relname in ('rto_offices', 'rto_settings', 'rto_fee_rates', 'rto_document_types', 'rto_case_payments',
                    'rto_case_events', 'rto_case_documents');
select pg_temp.expect((select count(*) = 0 from public.rto_cases where status in ('NEW', 'DOCUMENTS_PENDING', 'IN_PROCESS')),
  'no case is left in an old status');
select pg_temp.expect(exists (
    select 1 from public.bookings b join public.quotation_items i on i.quotation_id = b.quotation_id
    where b.organization_id = :'org' and i.description ilike '%rto%'
      and app_private.booking_quoted_rto(b) > 0),
  'the quotation''s RTO line is read as the amount collected');

-- ------------------------------------------------------------------ every booking opens a case
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000f003');
insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, quotation_id,
  assigned_user_id, booking_number, status, booking_amount, total_value, finance_required, exchange_required,
  expected_delivery_date, variant_id, color)
select b.organization_id, b.branch_id, b.team_id, b.customer_id, b.lead_id, null, b.assigned_user_id,
  'BK-RTOTEST-1', 'CONFIRMED', 25000, 1400000, false, false, current_date + 5, b.variant_id, b.color
from public.bookings b, ctx
where b.assigned_user_id = ctx.sc and b.branch_id = ctx.demo and b.deleted_at is null and b.variant_id is not null
order by b.created_at desc limit 1;
select c.id as case_id, c.booking_id as booking_id from public.rto_cases c join public.bookings b on b.id = c.booking_id
where b.booking_number = 'BK-RTOTEST-1' and b.organization_id = :'org' \gset
select pg_temp.expect((select status = 'DOCUMENTS' and assigned_user_id is null and registration_type = 'PERMANENT'
                       from public.rto_cases where id = :'case_id'),
  'a new booking opens an RTO case in Documents, unassigned, permanent registration');
select pg_temp.expect((select count(*) >= 6 from public.rto_case_documents
  where rto_case_id = :'case_id' and superseded_at is null and required), 'the registration checklist is written');
select pg_temp.expect((select estimated_amount > 0 from public.rto_cases where id = :'case_id'),
  'road tax and fees are estimated from the fee rates');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'exe' and resource_id = :'case_id'),
  'the branch RTO desk is told');
select pg_temp.expect((public.get_booking_rto(:'booking_id') -> 0 ->> 'cleared')::boolean = false,
  'Sales sees the case, not registered yet');
select pg_temp.expect((public.get_booking_rto(:'booking_id') -> 0 ->> 'can_upload')::boolean,
  'Sales can upload RTO papers');
select pg_temp.expect(not (public.get_booking_rto(:'booking_id') -> 0 ? 'quoted_amount'),
  'Sales never sees RTO money');
select pg_temp.expect_error('select public.get_rto_case_page()', 'RTO_PERMISSION_REQUIRED',
  'Sales cannot open the RTO desk');
select pg_temp.expect_error(format('select public.update_operational_case(%L, %L, 1, %L, %L, %L, gen_random_uuid())',
  'RTO', :'case_id', 'CANCELLED', '{}', 'x'), 'USE_RTO_DESK', 'the old operations desk is blocked for RTO');
select pg_temp.act_as(:'fin', '00000000-0000-4000-8000-00000000f004');
select pg_temp.expect_error(format('select public.get_rto_case_detail(%L)', :'case_id'),
  'RTO_PERMISSION_REQUIRED', 'another desk cannot read RTO cases');
select pg_temp.act_as(:'other', '00000000-0000-4000-8000-00000000f006');
select pg_temp.expect_error(format('select public.get_rto_case_detail(%L)', :'case_id'),
  'RTO_CASE_NOT_FOUND', 'another dealership cannot read the case');

-- ------------------------------------------------------------------ the executive takes it
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000f002');
select pg_temp.expect((public.get_rto_case_page('UNASSIGNED', null, null, null, null, 'BK-RTOTEST-1') ->> 'total')::int = 1,
  'executive sees it in Not taken');
select pg_temp.expect_error(format('select public.update_rto_case_details(%L, %s, %L)', :'case_id',
  pg_temp.v(:'case_id'), '{"buyer_type": "COMPANY"}'), 'RTO_CASE_NOT_YOURS', 'executive cannot work it before taking it');
select pg_temp.expect_error(format('select public.update_rto_case_work(%L, %s, %L, null, %L)', :'case_id',
  pg_temp.v(:'case_id'), 'ASSIGN', :'exe'), 'RTO_LEAD_REQUIRED', 'executive cannot assign');
select pg_temp.expect_error(format('select public.update_rto_case_work(%L, 99, %L)', :'case_id', 'TAKE'),
  'RTO_CASE_VERSION_CONFLICT', 'a stale version is refused');
select pg_temp.expect((public.update_rto_case_work(:'case_id', pg_temp.v(:'case_id'), 'TAKE') ->> 'assigned_user_id')::uuid = :'exe',
  'executive takes the case');
select pg_temp.expect((public.get_rto_case_detail(:'case_id') -> 'money' ->> 'quoted') is null
    and (public.get_rto_case_detail(:'case_id') -> 'money' ->> 'difference') is null,
  'executive never sees collected vs paid');
select pg_temp.expect_error(format('select public.save_rto_office(null, null, %L)',
  '{"state_code": "KA", "code": "KA-03", "name": "Indiranagar"}'), 'RTO_LEAD_REQUIRED', 'executive cannot add RTO offices');
select pg_temp.expect_error(format('select public.save_rto_settings(1, %L)', '{"tr_validity_days": 45}'),
  'RTO_LEAD_REQUIRED', 'executive cannot change RTO settings');

-- Company buyer, BH series: the checklist follows; then back to an individual.
select public.update_rto_case_details(:'case_id', pg_temp.v(:'case_id'),
  '{"buyer_type": "COMPANY", "registration_type": "BH"}') is not null;
select pg_temp.expect((select count(*) filter (where doc_group = 'COMPANY') > 0 and count(*) filter (where doc_group = 'BH') > 0
                         and count(*) filter (where doc_group = 'INDIVIDUAL') = 0
                       from public.rto_case_documents where rto_case_id = :'case_id' and superseded_at is null),
  'company and BH papers replace the individual checklist');
select public.update_rto_case_details(:'case_id', pg_temp.v(:'case_id'),
  '{"buyer_type": "INDIVIDUAL", "registration_type": "PERMANENT", "choice_number": "ka-03-mx-1234", "choice_fee": 15000}') is not null;
select pg_temp.expect((select choice_number = 'KA03MX1234' and choice_valid_until > current_date
                       from public.rto_cases where id = :'case_id'), 'a wanted number is stored cleanly with a validity');
select pg_temp.expect((select count(*) filter (where doc_group = 'CHOICE_NUMBER') > 0 and count(*) filter (where doc_group = 'BH') = 0
                       from public.rto_case_documents where rto_case_id = :'case_id' and superseded_at is null),
  'the choice-number allotment letter is asked for');
select pg_temp.expect_error(format('select public.update_rto_case_details(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  '{"registration_type": "SPECIAL"}'), 'INVALID_RTO_DETAILS', 'an unknown registration type is refused');

-- ------------------------------------------------------------------ the car must be ready before Vahan
select pg_temp.expect_error(format('select public.rto_vahan_step(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'SUBMIT', '{"application_number": "KA0325000001"}'), 'RTO_CAR_NOT_ALLOCATED', 'no submit before a car is allocated');
set local session_replication_role = replica;
insert into public.stock_allocations (organization_id, branch_id, stock_unit_id, booking_id, allocation_method, status,
  allocated_by, allocated_at, version, updated_at)
select :'org', :'demo', unit_row.id, :'booking_id', 'MANUAL', 'ALLOCATED', :'mgr', now(), 1, now()
from public.stock_units unit_row
where unit_row.organization_id = :'org' and unit_row.chassis_number is not null and unit_row.engine_number is not null
  and not exists (select 1 from public.stock_allocations a where a.stock_unit_id = unit_row.id and a.status <> 'RELEASED')
limit 1;
set local session_replication_role = origin;
select pg_temp.expect_error(format('select public.rto_vahan_step(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'SUBMIT', '{"application_number": "KA0325000001"}'), 'RTO_NEEDS_INSURANCE', 'no submit before the car is insured');
update public.insurance_cases set status = 'POLICY_ISSUED', insurer = 'HDFC ERGO', policy_number = 'TEST-RTO-POL-1',
  policy_start = current_date, od_end = current_date + 364, tp_end = current_date + 1094, version = version + 1
where booking_id = :'booking_id';
select pg_temp.expect((select status = 'VERIFIED' from public.rto_case_documents
  where rto_case_id = :'case_id' and superseded_at is null and auto_source = 'INSURANCE'),
  'the insurance policy is ticked by itself from the Insurance desk');
select pg_temp.expect_error(format('select public.rto_vahan_step(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'SUBMIT', '{"application_number": "KA0325000001"}'), 'RTO_DOCUMENTS_INCOMPLETE', 'no submit while papers are missing');

-- The Sales Consultant uploads Form 20; the desk is told and checks it.
select id as form20 from public.rto_case_documents where rto_case_id = :'case_id' and superseded_at is null
  and document_type ilike 'Form 20%' limit 1 \gset
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000f003');
insert into public.object_files (organization_id, resource_type, resource_id, bucket, object_key, mime_type, size_bytes,
  checksum, original_file_name)
values (:'org', 'rto_case', :'case_id', 'test', 'test/form20.pdf', 'application/pdf', 100, 'x', 'form20.pdf')
returning id as sc_file \gset
select pg_temp.expect(public.authorize_object_action(:'org', :'demo', 'rto_case', :'case_id', 'UPLOAD'),
  'Sales may upload to the RTO case');
select pg_temp.expect((public.set_rto_document(:'form20', (select version from public.rto_case_documents where id = :'form20'),
  'ATTACH', :'sc_file') ->> 'status') = 'RECEIVED', 'Sales attaches Form 20');
select pg_temp.expect_error(format('select public.set_rto_document(%L, %s, %L)', :'form20',
  (select version from public.rto_case_documents where id = :'form20'), 'VERIFY'),
  'RTO_CASE_NOT_YOURS', 'Sales cannot verify papers');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'exe' and event_type = 'rto.document_uploaded'),
  'the RTO executive is told a paper came in');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000f002');
select pg_temp.expect_error(format('select public.set_rto_document(%L, %s, %L)', :'form20',
  (select version from public.rto_case_documents where id = :'form20'), 'REJECT'),
  'RTO_REASON_REQUIRED', 'a rejection needs a reason');
select public.set_rto_document(:'form20', (select version from public.rto_case_documents where id = :'form20'),
  'REJECT', null, 'Financier signature missing') is not null;
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'sc' and event_type = 'rto.document_rejected'),
  'Sales is told the paper was rejected');
select pg_temp.expect(position('Financier signature missing' in public.log_rto_customer_message(:'case_id', 'DOCUMENTS',
  'WHATSAPP', 'PREVIEW') ->> 'message') > 0, 'the papers message lists what to give again');
select public.set_rto_document(d.id, d.version, 'SEEN_OFFLINE') from public.rto_case_documents d
where d.rto_case_id = :'case_id' and d.superseded_at is null and d.required and d.status in ('MISSING', 'REJECTED');
select pg_temp.expect_error(format('select public.rto_vahan_step(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'SUBMIT', '{"application_number": "KA0325000001"}'), 'RTO_TAX_NOT_PAID', 'no submit before road tax is paid');

-- ------------------------------------------------------------------ road tax and fees
select pg_temp.expect_error(format('select public.save_rto_payment(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'), 'ADD',
  '{"lines": [{"fee_code": "ROAD_TAX", "amount": -5}]}'), 'INVALID_RTO_PAYMENT', 'a negative fee is refused');
select public.save_rto_payment(:'case_id', pg_temp.v(:'case_id'), 'ADD',
  '{"lines": [{"fee_code": "ROAD_TAX", "amount": 138000}, {"fee_code": "REGISTRATION", "amount": 600},
             {"fee_code": "SMART_CARD", "amount": 200}, {"fee_code": "HSRP", "amount": 650}],
    "payment_mode": "ONLINE", "reference": "VAHAN-RCPT-001"}') is not null;
select pg_temp.expect((select paid_amount = 139450 and tax_paid_at is not null from public.rto_cases where id = :'case_id'),
  'paid total and road-tax date are kept');
select id as hsrp_line from public.rto_case_payments where rto_case_id = :'case_id' and fee_code = 'HSRP' \gset
select public.save_rto_payment(:'case_id', pg_temp.v(:'case_id'), 'VOID',
  jsonb_build_object('payment_id', :'hsrp_line', 'reason', 'Paid twice by mistake')) is not null;
select pg_temp.expect((select paid_amount = 138800 from public.rto_cases where id = :'case_id'), 'a voided line comes off the total');

-- No RTO office yet: the RTO Manager adds one for the branch and the open case picks it up.
select public.update_rto_case_details(:'case_id', pg_temp.v(:'case_id'), '{"rto_office_id": ""}') is not null;
select pg_temp.expect_error(format('select public.rto_vahan_step(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'SUBMIT', '{"application_number": "KA0325000001"}'), 'RTO_OFFICE_REQUIRED', 'no submit without an RTO office');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000f001');
select pg_temp.expect_error(format('select public.save_rto_office(null, null, %L)',
  '{"state_code": "KA", "code": "Indiranagar", "name": "Indiranagar"}'), 'INVALID_RTO_OFFICE', 'an office code must look like KA-03');
select public.save_rto_office(null, null, jsonb_build_object('state_code', 'KA', 'code', 'KA-99', 'name', 'Test RTO Office',
  'branch_ids', jsonb_build_array(:'demo'))) ->> 'id' as office_id \gset
select pg_temp.expect((select rto_office_id = :'office_id' from public.rto_cases where id = :'case_id'),
  'the new office is set on the open case');

-- ------------------------------------------------------------------ Vahan
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000f002');
select pg_temp.expect(cardinality(app_private.rto_submit_blockers(pg_temp.row(:'case_id'))) = 0, 'nothing blocks the submission');
select pg_temp.expect((public.rto_vahan_step(:'case_id', pg_temp.v(:'case_id'), 'SUBMIT',
  '{"application_number": "KA0325000001"}') ->> 'status') = 'SUBMITTED', 'submitted on Vahan');
select pg_temp.expect((select chassis_number is not null and engine_number is not null from public.rto_cases where id = :'case_id'),
  'chassis and engine are copied from the allocated car');
select pg_temp.expect(exists (select 1 from public.activities where activity_type = 'RTO_SUBMITTED'
  and metadata ->> 'rto_case_id' = :'case_id'), 'the customer timeline shows the application');
select pg_temp.expect_error(format('select public.update_rto_case_details(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  '{"buyer_type": "COMPANY"}'), 'RTO_APPLICATION_LOCKED', 'the application cannot change while it is on Vahan');
select pg_temp.expect_error(format('select public.rto_vahan_step(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'QUERY', '{}'), 'RTO_REASON_REQUIRED', 'a query needs its reason');
select pg_temp.expect((public.rto_vahan_step(:'case_id', pg_temp.v(:'case_id'), 'QUERY',
  '{"reason": "Form 21 stamp unclear"}') ->> 'status') = 'QUERY_RAISED', 'the RTO raised a query');
select pg_temp.expect((public.rto_vahan_step(:'case_id', pg_temp.v(:'case_id'), 'RESUBMIT') ->> 'status') = 'SUBMITTED'
    and (select query_count = 1 from public.rto_cases where id = :'case_id'), 'answered and resubmitted, the query is counted');

-- Temporary registration clears Delivery only while it is valid.
select pg_temp.expect(not app_private.booking_rto_cleared(:'booking_id'), 'Delivery is not cleared while on Vahan');
select pg_temp.expect((public.rto_vahan_step(:'case_id', pg_temp.v(:'case_id'), 'TEMPORARY',
  '{"tr_number": "KA53TR2026001234"}') ->> 'status') = 'TEMPORARY', 'a temporary registration is issued');
select pg_temp.expect((select tr_valid_until = current_date + 30 from public.rto_cases where id = :'case_id'),
  'it is valid for the configured 30 days');
select pg_temp.expect(app_private.booking_rto_cleared(:'booking_id'), 'a valid temporary registration clears Delivery');
update public.rto_cases set tr_valid_until = current_date - 1 where id = :'case_id';
select pg_temp.expect(not app_private.booking_rto_cleared(:'booking_id'), 'an expired one does not');
update public.rto_cases set tr_valid_until = current_date + 30 where id = :'case_id';
select pg_temp.expect((select position('booking_rto_cleared' in pg_get_functiondef(
    'public.update_operational_case(text,uuid,bigint,text,jsonb,text,uuid)'::regprocedure)) > 0
  and position('DELIVERY_NEEDS_REGISTRATION' in pg_get_functiondef(
    'public.update_operational_case(text,uuid,bigint,text,jsonb,text,uuid)'::regprocedure)) > 0),
  'Delivery refuses Delivered until the car is cleared by RTO');

-- The number.
select pg_temp.expect_error(format('select public.rto_vahan_step(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'REGISTER', '{"registration_number": "HELLO123"}'), 'RTO_REGISTRATION_NUMBER_INVALID', 'a number in the wrong format is refused');
select pg_temp.expect((public.rto_vahan_step(:'case_id', pg_temp.v(:'case_id'), 'REGISTER',
  '{"registration_number": "ka 53 mx 1234"}') ->> 'status') = 'REGISTERED', 'the number is allotted');
select pg_temp.expect((select registration_number = 'KA53MX1234' and registered_at is not null from public.rto_cases where id = :'case_id'),
  'the number is stored cleanly');
select pg_temp.expect(app_private.booking_rto_cleared(:'booking_id'), 'a registered car is cleared for delivery');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'sc' and event_type = 'rto.registered'),
  'Sales is told the number');
select pg_temp.expect((public.get_booking_rto(:'booking_id') -> 0 ->> 'registration_number') = 'KA53MX1234',
  'Sales sees the number');
select pg_temp.expect(position('KA53MX1234' in public.log_rto_customer_message(:'case_id', 'NUMBER', 'SMS', 'PREVIEW') ->> 'message') > 0,
  'the number message carries the number');
select pg_temp.expect_error(format('select public.rto_vahan_step(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'CORRECT', '{"registration_number": "KA53MX1235", "reason": "Typo"}'), 'RTO_LEAD_REQUIRED', 'only the manager corrects a number');
update public.rto_cases set registration_number = 'KA53MX9999'
where id = (select id from public.rto_cases where organization_id = :'org' and id <> :'case_id' and status = 'COMPLETED' limit 1);
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000f001');
select pg_temp.expect_error(format('select public.rto_vahan_step(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'CORRECT', '{"registration_number": "KA53MX9999", "reason": "Typo"}'), 'RTO_REGISTRATION_NUMBER_TAKEN',
  'a number already on another car is refused');
select pg_temp.expect((public.get_rto_case_detail(:'case_id') -> 'money' ->> 'paid')::numeric = 138800
    and (public.get_rto_case_detail(:'case_id') -> 'permissions' ->> 'is_lead')::boolean, 'the manager sees what was paid');

-- ------------------------------------------------------------------ plate and RC
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000f002');
select pg_temp.expect((public.get_rto_plate_rc_page('PLATE_ORDER', null, 'KA53MX1234') ->> 'total')::int = 1,
  'the car waits in Plates to order');
select pg_temp.expect((public.update_rto_plate_rc(array[:'case_id']::uuid[], 'PLATE_FITTED', '{}', pg_temp.v(:'case_id')) ->> 'done')::int = 1,
  'plate fitted');
select pg_temp.expect((select plate_ordered_at is not null and plate_received_at is not null from public.rto_cases where id = :'case_id'),
  'ordered and received are filled in with it');
select public.update_rto_plate_rc(array[:'case_id']::uuid[], 'FITMENT_UPLOADED', '{}', pg_temp.v(:'case_id')) is not null;
select pg_temp.expect((select status = 'REGISTERED' from public.rto_cases where id = :'case_id'), 'still open while the RC is awaited');
select pg_temp.expect_error(format('select public.log_rto_customer_message(%L, %L, %L, %L)', :'case_id', 'RC_READY', 'SMS', 'PREVIEW'),
  'RTO_RC_NOT_RECEIVED', 'no RC message before the card is in');
select public.update_rto_plate_rc(array[:'case_id']::uuid[], 'RC_RECEIVED', '{}', pg_temp.v(:'case_id')) is not null;
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'sc' and event_type = 'rto.rc_ready'),
  'Sales is told the RC card is in');
select pg_temp.expect((public.update_rto_plate_rc(array[:'case_id']::uuid[], 'RC_HANDED', '{"handed_to": "Customer"}',
  pg_temp.v(:'case_id')) ->> 'completed')::int = 1, 'RC handed over: the case is completed');
select pg_temp.expect((select status = 'COMPLETED' and completed_at is not null from public.rto_cases where id = :'case_id'),
  'completed');
select pg_temp.expect_error(format('select public.close_rto_case(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  'Customer changed mind'), 'RTO_CASE_COMPLETED', 'a completed case cannot be cancelled');
-- Batch: cases that are not registered, or not the executive's, are skipped.
select pg_temp.expect((public.update_rto_plate_rc(array[:'case_id', (select id from public.rto_cases
    where organization_id = :'org' and status = 'COMPLETED' and id <> :'case_id' limit 1)]::uuid[], 'PLATE_ORDERED',
  '{"vendor": "Rosmerta"}') ->> 'skipped')::int = 2, 'a batch skips cases it cannot work');

-- ------------------------------------------------------------------ cancelling
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000f003');
insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, quotation_id,
  assigned_user_id, booking_number, status, booking_amount, total_value, finance_required, exchange_required,
  expected_delivery_date, variant_id, color)
select organization_id, branch_id, team_id, customer_id, lead_id, null, assigned_user_id,
  'BK-RTOTEST-2', 'CONFIRMED', 25000, 1400000, false, false, current_date + 9, variant_id, color
from public.bookings where id = :'booking_id';
select c.id as case2, c.booking_id as booking2 from public.rto_cases c join public.bookings b on b.id = c.booking_id
where b.booking_number = 'BK-RTOTEST-2' and b.organization_id = :'org' \gset
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000f002');
select public.update_rto_case_work(:'case2', pg_temp.v(:'case2'), 'TAKE') is not null;
select pg_temp.expect_error(format('select public.close_rto_case(%L, %s, %L)', :'case2', pg_temp.v(:'case2'), 'no'),
  'RTO_REASON_REQUIRED', 'a cancel needs a reason');
select pg_temp.expect((public.update_rto_case_work(:'case2', pg_temp.v(:'case2'), 'FOLLOWUP', 'Call for PAN',
  null, now() + interval '1 day') ->> 'status') = 'DOCUMENTS', 'a follow-up is set');
update public.bookings set status = 'CANCELLED' where id = :'booking2';
select pg_temp.expect((select status = 'CANCELLED' from public.rto_cases where id = :'case2'),
  'a cancelled booking cancels its RTO case');
select pg_temp.expect_error(format('select public.update_rto_case_work(%L, %s, %L, %L)', :'case2', pg_temp.v(:'case2'),
  'REOPEN', 'Booking back'), 'RTO_LEAD_REQUIRED', 'only the manager reopens');

-- ------------------------------------------------------------------ pages, reports, performance
select pg_temp.expect((public.get_rto_dashboard() ->> 'kpis') is not null and (public.get_rto_dashboard() ->> 'money') is null,
  'the executive dashboard has no money');
select pg_temp.expect(jsonb_array_length(public.get_rto_offices() -> 'rows') >= 1 and not (public.get_rto_offices() ->> 'is_lead')::boolean,
  'the executive can view RTO offices');
select pg_temp.expect((public.get_rto_settings() -> 'fee_rates') is not null, 'the executive can view fee rates');
select pg_temp.expect(((public.get_rto_performance() -> 'kpis') ->> 'registered')::int >= 1
    and ((public.get_rto_performance() -> 'kpis') ->> 'submitted')::int >= 2, 'My Performance counts the work');
select pg_temp.expect_error(format('select public.get_rto_performance(null, null, %L)', :'mgr'),
  'RTO_LEAD_REQUIRED', 'executive cannot see someone else''s performance');
select pg_temp.expect_error(format('select public.request_report_export(%L, null, gen_random_uuid(), %L)', 'RTO_COLLECTED_VS_PAID', 'CSV'),
  'REPORT_EXPORT_PERMISSION_REQUIRED', 'executive cannot export collected vs paid');
select pg_temp.expect((public.request_report_export('RTO_REGISTER', null, gen_random_uuid(), 'CSV') ->> 'status') = 'QUEUED',
  'executive can export the RTO register');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000f001');
select pg_temp.expect((public.get_rto_dashboard() -> 'money') is not null, 'the manager dashboard has collected vs paid');
select pg_temp.expect(jsonb_array_length(public.get_rto_performance() -> 'people') >= 2, 'the manager sees each person');
select pg_temp.expect((public.request_report_export('RTO_COLLECTED_VS_PAID', null, gen_random_uuid(), 'CSV') ->> 'status') = 'QUEUED',
  'the manager can export collected vs paid');
select pg_temp.expect(bool_and(jsonb_typeof(app_private.rto_report_rows(jsonb_populate_record(null::public.report_exports,
    jsonb_build_object('id', gen_random_uuid(), 'organization_id', :'org', 'requested_by', :'mgr', 'report_key', k,
      'period_from', current_date - 60, 'period_to', current_date)))) = 'array'), 'every RTO report builds')
from unnest(array['RTO_REGISTER', 'RTO_PENDING', 'RTO_FEES', 'RTO_PLATES_RC', 'RTO_TEMPORARY', 'RTO_TEAM',
  'RTO_COLLECTED_VS_PAID']) k;
select pg_temp.expect((public.update_rto_case_work(:'case2', pg_temp.v(:'case2'), 'REOPEN', 'Booking back') ->> 'status') = 'DOCUMENTS',
  'the manager reopens a cancelled case');

-- ------------------------------------------------------------------ audit trail
select pg_temp.expect((select count(distinct action) >= 12 from public.audit_logs
  where resource_type = 'rto_case' and resource_id = :'case_id'), 'every step is in the audit trail');

rollback;
