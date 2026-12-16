-- Insurance desk end-to-end flows against the local database, as the real demo users, inside one
-- transaction that is rolled back (nothing is kept). Needs the demo organization
-- "Go Digital Demo Motors (Test Only)".
--
--   npm run test:insurance:sql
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
-- The error a statement raises ('' when it works).
create function pg_temp.try_error(statement text) returns text language plpgsql as $$
begin
  execute statement;
  return '';
exception when others then
  return sqlerrm;
end;
$$;
create function pg_temp.act_as(user_id uuid, session_id uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', session_id)::text, true);
$$;
create function pg_temp.v(case_id uuid) returns bigint language sql as $$
  select version from public.insurance_cases where id = case_id;
$$;

create temp table ctx as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.branches where organization_id = organization_row.id and name = 'Mysuru Showroom') as mys,
  (select id from public.profiles where email = 'insurance-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'insurance-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'sales-consultant@demo.go-digital.invalid') as sc,
  (select id from public.profiles where email = 'finance-executive@demo.go-digital.invalid') as fin,
  (select id from public.profiles where email = 'rto-manager@demo.go-digital.invalid') as rto,
  (select id from public.profiles where email = 'delivery-manager@demo.go-digital.invalid') as dlv
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx where org is not null and demo is not null and mgr is not null
  and exe is not null and sc is not null and fin is not null) = 1, 'demo organization, branches and people exist');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-00000000e001'::uuid, mgr, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e002'::uuid, exe, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e003'::uuid, sc, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e004'::uuid, fin, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e005'::uuid, rto, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e006'::uuid, dlv, now(), now(), 'aal2'::auth.aal_level from ctx;
select mgr as mgr, exe as exe, sc as sc, fin as fin, rto as rto, dlv as dlv, org as org from ctx \gset

select pg_temp.expect(bool_and(has_function_privilege('authenticated', p.oid, 'execute')),
  'the app can call every Insurance function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname like '%insurance%';
select pg_temp.expect(not bool_or(has_function_privilege('anon', p.oid, 'execute')),
  'signed-out callers cannot call any Insurance function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname like '%insurance%';
select pg_temp.expect(not bool_or(has_table_privilege('authenticated', c.oid, 'SELECT')
    or has_table_privilege('authenticated', c.oid, 'INSERT') or has_table_privilege('authenticated', c.oid, 'UPDATE')),
  'the app cannot read or write the new Insurance tables directly (payout stays private)')
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
  and c.relname in ('insurance_insurers', 'insurance_insurer_payouts', 'insurance_quotes', 'insurance_case_payouts',
                    'insurance_case_events', 'insurance_endorsements', 'insurance_renewals', 'insurance_case_documents');

-- ------------------------------------------------------------------ every booking opens a case
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000e003');
insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, quotation_id,
  assigned_user_id, booking_number, status, booking_amount, total_value, finance_required, exchange_required,
  expected_delivery_date, variant_id, color)
select b.organization_id, b.branch_id, b.team_id, b.customer_id, b.lead_id, null, b.assigned_user_id,
  'BK-INSTEST-1', 'CONFIRMED', 25000, 1400000, false, false, current_date + 5, b.variant_id, b.color
from public.bookings b, ctx
where b.assigned_user_id = ctx.sc and b.branch_id = ctx.demo and b.deleted_at is null
order by b.created_at desc limit 1;
select c.id as case_id, c.booking_id as booking_id from public.insurance_cases c join public.bookings b on b.id = c.booking_id
where b.booking_number = 'BK-INSTEST-1' and b.organization_id = :'org' \gset
select pg_temp.expect((select status = 'QUOTE_PENDING' and assigned_user_id is null from public.insurance_cases
  where id = :'case_id'), 'a new booking opens an insurance case in Quotes to get, unassigned');
select pg_temp.expect((select count(*) >= 5 from public.insurance_case_documents
  where insurance_case_id = :'case_id' and superseded_at is null and required), 'the KYC checklist is written');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'exe' and resource_id = :'case_id'),
  'the branch Insurance desk is told');
select pg_temp.expect((public.get_booking_insurance(:'booking_id') -> 0 ->> 'insured')::boolean = false,
  'Sales sees the case, not insured yet');
select pg_temp.expect((public.get_booking_insurance(:'booking_id') -> 0 ->> 'can_upload')::boolean,
  'Sales can upload KYC documents');
select pg_temp.expect_error('select public.get_insurance_case_page()', 'INSURANCE_PERMISSION_REQUIRED',
  'Sales cannot open the Insurance desk');
select pg_temp.expect_error(format('select public.update_operational_case(%L, %L, 1, %L, %L, %L, gen_random_uuid())',
  'INSURANCE', :'case_id', 'CANCELLED', '{}', 'x'), 'USE_INSURANCE_DESK', 'the old operations desk is blocked for Insurance');
select pg_temp.act_as(:'fin', '00000000-0000-4000-8000-00000000e004');
select pg_temp.expect_error(format('select public.get_insurance_case_detail(%L)', :'case_id'),
  'INSURANCE_PERMISSION_REQUIRED', 'another desk cannot read insurance cases');

-- ------------------------------------------------------------------ RTO and Delivery wait for the policy
-- The booking opened its RTO case too (RTO desk, 2026-12-16).
select id as rto_case from public.rto_cases where booking_id = :'booking_id' \gset
insert into public.delivery_cases (organization_id, branch_id, booking_id, customer_id, status, created_by)
select b.organization_id, b.branch_id, b.id, b.customer_id, 'CHECKLIST_PENDING', :'dlv'
from public.bookings b where b.id = :'booking_id' returning id as delivery_case \gset
select pg_temp.act_as(:'rto', '00000000-0000-4000-8000-00000000e005');
select pg_temp.expect('Car not insured yet (Insurance)' = any(app_private.rto_submit_blockers(
  (select r from public.rto_cases r where r.id = :'rto_case'))), 'RTO cannot submit an uninsured car');
select pg_temp.act_as(:'dlv', '00000000-0000-4000-8000-00000000e006');
select pg_temp.expect_error(format('select public.update_operational_case(%L, %L, 1, %L, %L, %L, gen_random_uuid())',
  'DELIVERY', :'delivery_case', 'READY', '{}', 'Ready to hand over'), 'DELIVERY_NEEDS_INSURANCE',
  'Delivery cannot mark an uninsured car ready');

-- ------------------------------------------------------------------ the executive takes it
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect((public.get_insurance_case_page('UNASSIGNED', null, null, null, 'BK-INSTEST-1') ->> 'total')::int = 1,
  'executive sees it in Not taken');
select pg_temp.expect_error(format('select public.update_insurance_case_details(%L, %s, %L)', :'case_id',
  pg_temp.v(:'case_id'), '{"kyc_reference": "X1"}'), 'INSURANCE_CASE_NOT_YOURS', 'executive cannot work it before taking it');
select pg_temp.expect_error(format('select public.update_insurance_case_work(%L, %s, %L, null, %L)', :'case_id',
  pg_temp.v(:'case_id'), 'ASSIGN', :'exe'), 'INSURANCE_LEAD_REQUIRED', 'executive cannot assign');
select pg_temp.expect_error(format('select public.update_insurance_case_work(%L, 99, %L)', :'case_id', 'TAKE'),
  'INSURANCE_CASE_VERSION_CONFLICT', 'a stale version is refused');
select pg_temp.expect((public.update_insurance_case_work(:'case_id', pg_temp.v(:'case_id'), 'TAKE') ->> 'assigned_user_id')::uuid = :'exe',
  'executive takes the case');
select pg_temp.expect((public.get_insurance_case_detail(:'case_id') -> 'payout') = 'null'::jsonb, 'executive never sees payout');
select pg_temp.expect_error(format('select public.save_insurance_insurer(null, null, %L)', '{"name": "Acko"}'),
  'INSURANCE_LEAD_REQUIRED', 'executive cannot add insurers');

-- Company buyer and an NCB from the exchange car: the checklist follows.
select public.update_insurance_case_details(:'case_id', pg_temp.v(:'case_id'),
  '{"buyer_type": "COMPANY", "ncb_source": "EXCHANGE", "ncb_percent": 25, "previous_insurer": "Bajaj Allianz",
    "kyc_reference": "CKYC0012345678", "chassis_number": "ma3test000001", "engine_number": "k12test0001"}') is not null;
select pg_temp.expect((select count(*) filter (where doc_group = 'COMPANY') > 0 and count(*) filter (where doc_group = 'NCB_TRANSFER') = 3
                         and count(*) filter (where doc_group = 'INDIVIDUAL') = 0
                       from public.insurance_case_documents where insurance_case_id = :'case_id' and superseded_at is null),
  'company KYC and NCB transfer papers replace the individual checklist');
select pg_temp.expect((select chassis_number = 'MA3TEST000001' from public.insurance_cases where id = :'case_id'),
  'chassis is stored in capitals');

-- ------------------------------------------------------------------ quotes from two insurers
select id as hdfc from public.insurance_insurers where organization_id = :'org' and name = 'HDFC ERGO' \gset
select id as tata from public.insurance_insurers where organization_id = :'org' and name = 'Tata AIG' \gset
select public.save_insurance_quote(:'case_id', null, null, 'SAVE', jsonb_build_object('insurer_id', :'hdfc', 'idv', 1130000,
  'od_premium', 24000, 'tp_premium', 9786, 'pa_premium', 1050, 'gst_amount', 7000, 'discount_amount', 1000,
  'addons', '[{"code": "ZERO_DEP", "premium": 4000}, {"code": "ROADSIDE_ASSIST", "premium": 300}]'::jsonb,
  'valid_until', current_date + 7)) ->> 'quote_id' as q1 \gset
select public.save_insurance_quote(:'case_id', null, null, 'SAVE', jsonb_build_object('insurer_id', :'tata', 'idv', 1120000,
  'od_premium', 22500, 'tp_premium', 9786, 'pa_premium', 1050, 'gst_amount', 6000, 'valid_until', current_date + 7)) ->> 'quote_id' as q2 \gset
select pg_temp.expect((select total_premium = 24000 + 9786 + 1050 + 4300 + 7000 - 1000 from public.insurance_quotes where id = :'q1'),
  'the quote total is OD + TP + PA + add-ons + GST - discount');
select pg_temp.expect_error(format('select public.save_insurance_quote(%L, null, null, %L, %L)', :'case_id', 'SAVE',
  jsonb_build_object('insurer_id', :'hdfc', 'od_premium', -5, 'tp_premium', 0, 'gst_amount', 0)),
  'INVALID_INSURANCE_QUOTE', 'negative premiums are refused');
select pg_temp.expect(position('HDFC ERGO' in public.log_insurance_customer_message(:'case_id', 'QUOTES', 'WHATSAPP', 'PREVIEW') ->> 'message') > 0,
  'the quote message lists every insurer');
select pg_temp.expect((public.log_insurance_customer_message(:'case_id', 'QUOTES', 'WHATSAPP', 'MANUAL') ->> 'status') = 'QUOTE_SHARED',
  'sharing quotes moves the case to Quotes shared');

-- ------------------------------------------------------------------ customer picks, covers, KYC
select pg_temp.expect((public.choose_insurance_quote(:'case_id', pg_temp.v(:'case_id'), :'q1') ->> 'status') = 'CUSTOMER_ACCEPTED',
  'the customer takes HDFC ERGO');
select pg_temp.expect((select covers @> array['SECTION_TP', 'SECTION_OD', 'SECTION_PA', 'ZERO_DEP', 'ROADSIDE_ASSIST']
                         and insurer = 'HDFC ERGO' and ncb_percent = 25 from public.insurance_cases where id = :'case_id'),
  'covers, insurer and premium are copied from the chosen quote');
select pg_temp.expect_error(format('select public.update_insurance_covers(%L, %s, %L, now(), null, now())', :'case_id',
  pg_temp.v(:'case_id'), '{SECTION_OD}'), 'INSURANCE_MANDATORY_COVER_MISSING', 'third-party cover cannot be dropped');
select pg_temp.expect_error(format('select public.submit_insurance_proposal(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  '{"premium_paid_amount": 45000, "premium_payment_mode": "DEALER_COLLECTED"}'), 'INSURANCE_OPTION_FORM_REQUIRED',
  'no proposal before the Customer Option Form is signed');
select public.update_insurance_covers(:'case_id', pg_temp.v(:'case_id'),
  (select covers from public.insurance_cases where id = :'case_id'), now() - interval '1 hour', null, now() - interval '1 hour') is not null;
select pg_temp.expect_error(format('select public.submit_insurance_proposal(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  '{"premium_paid_amount": 45000, "premium_payment_mode": "DEALER_COLLECTED"}'), 'INSURANCE_DOCUMENTS_PENDING',
  'no proposal while KYC documents are missing');

-- The Sales Consultant uploads a document; the desk is told and verifies it.
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000e003');
insert into public.object_files (organization_id, resource_type, resource_id, bucket, object_key, mime_type, size_bytes,
  checksum, original_file_name)
values (:'org', 'insurance_case', :'case_id', 'test', 'test/gst.pdf', 'application/pdf', 100, 'x', 'gst.pdf')
returning id as sc_file \gset
select id as gst_doc, version as gst_version from public.insurance_case_documents where insurance_case_id = :'case_id'
  and superseded_at is null and document_type = 'GST certificate' \gset
select pg_temp.expect((public.set_insurance_document(:'gst_doc', :'gst_version', 'ATTACH', :'sc_file') ->> 'status') = 'RECEIVED',
  'Sales uploads the GST certificate');
select pg_temp.expect_error(format('select public.set_insurance_document(%L, %s, %L)', :'gst_doc', :'gst_version' + 1, 'VERIFY'),
  'INSURANCE_CASE_NOT_YOURS', 'Sales cannot verify documents');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'exe' and event_type = 'insurance.document_uploaded'
  and resource_id = :'case_id'), 'the case owner is told about the upload');
select public.set_insurance_document(:'gst_doc', :'gst_version' + 1, 'VERIFY') is not null;
select count(public.set_insurance_document(d.id, d.version, 'SEEN_OFFLINE')) >= 1 from public.insurance_case_documents d
where d.insurance_case_id = :'case_id' and d.superseded_at is null and d.status = 'MISSING';

-- ------------------------------------------------------------------ proposal and policy
select pg_temp.expect((public.submit_insurance_proposal(:'case_id', pg_temp.v(:'case_id'),
  '{"proposal_number": "PR-T-1", "premium_paid_amount": 45136, "premium_payment_mode": "DEALER_COLLECTED",
    "premium_payment_reference": "UPI-TEST", "premium_paid_at": "2026-12-15"}') ->> 'status') = 'PROPOSAL_SUBMITTED',
  'the proposal goes with the premium payment');
select pg_temp.expect_error(format('select public.issue_insurance_policy(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  jsonb_build_object('policy_number', 'HDFC-T-1', 'policy_start', current_date)), 'INSURANCE_POLICY_FILE_REQUIRED',
  'a policy needs its copy');
insert into public.object_files (organization_id, resource_type, resource_id, bucket, object_key, mime_type, size_bytes,
  checksum, original_file_name)
values (:'org', 'insurance_case', :'case_id', 'test', 'test/policy.pdf', 'application/pdf', 100, 'x', 'policy.pdf')
returning id as policy_file \gset
select pg_temp.expect((public.issue_insurance_policy(:'case_id', pg_temp.v(:'case_id'),
  jsonb_build_object('policy_number', 'HDFC-T-1', 'policy_start', current_date, 'policy_file_id', :'policy_file')) ->> 'status') = 'POLICY_ISSUED',
  'the policy is issued');
select pg_temp.expect((select od_end = (current_date + interval '1 year')::date - 1 and tp_end = (current_date + interval '3 years')::date - 1
                       from public.insurance_cases where id = :'case_id'), 'OD ends in 1 year and TP in 3 by default');
select pg_temp.expect(app_private.booking_insured(:'booking_id'), 'the booking now counts as insured');
-- Insured: RTO and Delivery move past the insurance check (their own checks come next).
select pg_temp.act_as(:'rto', '00000000-0000-4000-8000-00000000e005');
select pg_temp.expect(not 'Car not insured yet (Insurance)' = any(app_private.rto_submit_blockers(
  (select r from public.rto_cases r where r.id = :'rto_case'))), 'once insured, RTO is held only by its own checks');
select pg_temp.expect((select status = 'VERIFIED' and auto_source = 'INSURANCE' from public.rto_case_documents
  where rto_case_id = :'rto_case' and superseded_at is null and auto_source = 'INSURANCE'),
  'the RTO checklist ticks the insurance policy by itself');
select pg_temp.act_as(:'dlv', '00000000-0000-4000-8000-00000000e006');
select pg_temp.expect((select sqlerrm_text <> 'DELIVERY_NEEDS_INSURANCE' from (select pg_temp.try_error(format(
  'select public.update_operational_case(%L, %L, 1, %L, %L, %L, gen_random_uuid())',
  'DELIVERY', :'delivery_case', 'READY', '{}', 'Ready to hand over')) as sqlerrm_text) x),
  'once insured, Delivery is held only by its own checks');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect_error(format('select public.save_insurance_quote(%L, null, null, %L, %L)', :'case_id', 'SAVE',
  jsonb_build_object('insurer_id', :'hdfc', 'od_premium', 1, 'tp_premium', 1, 'gst_amount', 0)),
  'INSURANCE_ALREADY_INSURED', 'quotes are locked once insured');
select pg_temp.expect_error(format('select public.record_insurance_payout(%L, 15, 3600, null, null, null)', :'case_id'),
  'INSURANCE_LEAD_REQUIRED', 'executive cannot record payout');

-- Endorsement: the bank goes on the policy.
select public.save_insurance_endorsement(:'case_id', null, null, 'REQUEST', 'HYPOTHECATION', 'Add HDFC Bank') ->> 'endorsement_id' as end_id \gset
select public.save_insurance_endorsement(:'case_id', :'end_id', 1, 'DONE', null, null, 'END-T-1') is not null;
select pg_temp.expect((select hypothecation_on_policy from public.insurance_cases where id = :'case_id'),
  'a hypothecation endorsement marks the bank on the policy');

-- ------------------------------------------------------------------ the manager
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect((public.get_insurance_case_detail(:'case_id') -> 'payout') <> 'null'::jsonb, 'the manager sees payout');
select public.record_insurance_payout(:'case_id', 18.5, 4440, 4440, current_date, 'PO-T-1') is not null;
select pg_temp.expect((select payout_received = 4440 from public.insurance_case_payouts where insurance_case_id = :'case_id'),
  'payout is recorded');
select pg_temp.expect((public.get_insurance_dashboard() -> 'payout') <> 'null'::jsonb
  and (public.get_insurance_dashboard() -> 'team') <> 'null'::jsonb, 'the manager dashboard has team and payout');
select pg_temp.expect((public.request_report_export('INSURANCE_PAYOUT', null, gen_random_uuid(), 'CSV') ->> 'status') = 'QUEUED',
  'the manager can export the payout report');

-- ------------------------------------------------------------------ own policy
insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, quotation_id,
  assigned_user_id, booking_number, status, booking_amount, total_value, finance_required, exchange_required,
  expected_delivery_date, variant_id, color)
select b.organization_id, b.branch_id, b.team_id, b.customer_id, b.lead_id, null, b.assigned_user_id,
  'BK-INSTEST-2', 'CONFIRMED', 25000, 1200000, false, false, current_date + 9, b.variant_id, b.color
from public.bookings b, ctx
where b.assigned_user_id = ctx.sc and b.branch_id = ctx.demo and b.deleted_at is null
order by b.created_at desc limit 1;
select c.id as own_id from public.insurance_cases c join public.bookings b on b.id = c.booking_id
where b.booking_number = 'BK-INSTEST-2' and b.organization_id = :'org' \gset
select public.set_insurance_own_policy(:'own_id', pg_temp.v(:'own_id'), 'START') is not null;
select pg_temp.expect((select bool_and(doc_group = 'OWN_POLICY') from public.insurance_case_documents
  where insurance_case_id = :'own_id' and superseded_at is null), 'own policy switches to its own checklist');
insert into public.object_files (organization_id, resource_type, resource_id, bucket, object_key, mime_type, size_bytes,
  checksum, original_file_name)
values (:'org', 'insurance_case', :'own_id', 'test', 'test/own.pdf', 'application/pdf', 100, 'x', 'own.pdf')
returning id as own_file \gset
select count(public.set_insurance_document(d.id, d.version, 'SEEN_OFFLINE')) >= 1 from public.insurance_case_documents d
where d.insurance_case_id = :'own_id' and d.superseded_at is null;
select pg_temp.expect_error(format('select public.set_insurance_own_policy(%L, %s, %L, %L)', :'own_id', pg_temp.v(:'own_id'), 'VERIFY',
  jsonb_build_object('insurer', 'Acko', 'policy_number', 'ACK-T', 'policy_start', current_date - 400, 'od_end', current_date - 36,
    'tp_end', current_date + 700, 'covers', '["SECTION_TP","SECTION_OD"]'::jsonb, 'chassis_number', 'CH-T', 'policy_file_id', :'own_file')),
  'INSURANCE_POLICY_EXPIRED', 'an expired own policy is refused');
select pg_temp.expect((public.set_insurance_own_policy(:'own_id', pg_temp.v(:'own_id'), 'VERIFY',
  jsonb_build_object('insurer', 'Acko', 'policy_number', 'ACK-T', 'policy_start', current_date - 3, 'od_end', current_date + 360,
    'tp_end', current_date + 1090, 'covers', '["SECTION_TP","SECTION_OD"]'::jsonb, 'chassis_number', 'CH-T', 'policy_file_id', :'own_file')) ->> 'status') = 'OWN_POLICY',
  'the checked own policy counts as insured');

-- ------------------------------------------------------------------ renewals
update public.insurance_cases set od_end = current_date + 20 where id = :'case_id';
select pg_temp.expect((public.get_insurance_renewals_page('DUE_30', null, 'BK-INSTEST-1') ->> 'total')::int = 1,
  'a policy ending in 20 days is on Renewals');
select (public.get_insurance_renewals_page('DUE_30', null, 'BK-INSTEST-1') -> 'rows' -> 0 ->> 'id') as ren_id \gset
select public.update_insurance_renewal(:'ren_id', 1, 'CONTACT', '{"note": "Called"}') is not null;
select pg_temp.expect_error(format('select public.update_insurance_renewal(%L, 2, %L, %L)', :'ren_id', 'FOLLOWUP',
  jsonb_build_object('followup_at', now() + interval '400 days')), 'INVALID_INSURANCE_FOLLOWUP', 'a far-off follow-up is refused');
select pg_temp.expect((public.update_insurance_renewal(:'ren_id', 2, 'RENEWED',
  '{"renewed_insurer": "HDFC ERGO", "renewed_policy_number": "REN-T-1", "renewed_premium": 21000}') ->> 'status') = 'RENEWED',
  'the renewal is recorded');
select pg_temp.expect((select od_end = (current_date + 20 + interval '1 year')::date from public.insurance_cases where id = :'case_id'),
  'renewing rolls the own-damage end a year forward');

-- ------------------------------------------------------------------ cancelling the booking
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000e003');
insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, quotation_id,
  assigned_user_id, booking_number, status, booking_amount, total_value, finance_required, exchange_required,
  expected_delivery_date, variant_id, color)
select b.organization_id, b.branch_id, b.team_id, b.customer_id, b.lead_id, null, b.assigned_user_id,
  'BK-INSTEST-3', 'CONFIRMED', 25000, 1200000, false, false, current_date + 9, b.variant_id, b.color
from public.bookings b, ctx
where b.assigned_user_id = ctx.sc and b.branch_id = ctx.demo and b.deleted_at is null
order by b.created_at desc limit 1;
update public.bookings set status = 'CANCELLED' where booking_number = 'BK-INSTEST-3' and organization_id = :'org';
select pg_temp.expect(exists (select 1 from public.insurance_cases c join public.bookings b on b.id = c.booking_id
  where b.booking_number = 'BK-INSTEST-3' and c.status = 'CANCELLED'), 'cancelling a booking cancels its open case');
update public.bookings set status = 'CANCELLED' where booking_number = 'BK-INSTEST-1' and organization_id = :'org';
select pg_temp.expect(exists (select 1 from public.insurance_cases where id = :'case_id' and status = 'POLICY_ISSUED'),
  'an issued policy is kept when the booking is cancelled');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'mgr' and event_type = 'insurance.booking_cancelled'
  and resource_id = :'case_id'), 'the Insurance Manager is told to cancel it with the insurer');

-- ------------------------------------------------------------------ reports, RTO and Delivery
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect_error(format('select public.request_report_export(%L, null, gen_random_uuid(), %L)', 'INSURANCE_PAYOUT', 'CSV'),
  'REPORT_EXPORT_PERMISSION_REQUIRED', 'executive cannot export the payout report');
select pg_temp.expect((public.request_report_export('INSURANCE_REGISTER', null, gen_random_uuid(), 'CSV') ->> 'status') = 'QUEUED',
  'executive can export the case register');
select pg_temp.expect((select position('booking_insured' in pg_get_functiondef(
  'public.get_operational_case_workspace_page(text,text,text,date,date,integer,integer,text,text)'::regprocedure)) > 0),
  'RTO and Delivery lists carry the insured flag');

-- ------------------------------------------------------------------ audit trail
select pg_temp.expect((select count(distinct action) >= 10 from public.audit_logs
  where resource_type = 'insurance_case' and resource_id = :'case_id'), 'every step is in the audit trail');
select pg_temp.expect((select count(*) >= 3 from public.activities
  where activity_type like 'INSURANCE\_%' and metadata ->> 'insurance_case_id' = :'case_id'),
  'the customer timeline shows the insurance steps');

rollback;
