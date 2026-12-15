-- Finance desk end-to-end flows against the local database, as the real demo users, inside one
-- transaction that is rolled back (nothing is kept). Needs the demo organization
-- "Go Digital Demo Motors (Test Only)".
--
--   npm run test:finance:sql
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
-- Runs a statement and checks it is refused with the given message.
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

create temp table ctx as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Whitefield Showroom') as wf,
  (select id from public.branches where organization_id = organization_row.id and name = 'Mysuru Showroom') as mys,
  (select id from public.profiles where email = 'finance-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'finance-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'sales-consultant@demo.go-digital.invalid') as sc,
  (select id from public.profiles where email = 'inventory-executive@demo.go-digital.invalid') as inv
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx where org is not null and demo is not null and wf is not null
  and mgr is not null and exe is not null and sc is not null) = 1, 'demo organization, branches and people exist');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-00000000f001'::uuid, mgr, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000f002'::uuid, exe, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000f003'::uuid, sc, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000f004'::uuid, inv, now(), now(), 'aal2'::auth.aal_level from ctx;
create temp table t(k text primary key, v jsonb);
-- Checks below run as the database owner with each demo user's session claims, so they can read
-- the tables directly; the app role's own rights are checked here instead.
select pg_temp.expect(bool_and(has_function_privilege('authenticated', p.oid, 'execute')),
  'the app can call every Finance function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and (p.proname like '%finance%');
select pg_temp.expect(not bool_or(has_function_privilege('anon', p.oid, 'execute')),
  'signed-out callers cannot call any Finance function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and (p.proname like '%finance%');
select pg_temp.expect(not bool_or(has_table_privilege('authenticated', c.oid, 'INSERT')
    or has_table_privilege('authenticated', c.oid, 'UPDATE') or has_table_privilege('authenticated', c.oid, 'DELETE')),
  'the app cannot write Finance tables directly')
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and c.relname like 'finance%';

-- ------------------------------------------------------------------ a booking opens a case
-- A copy of one of the Sales Consultant's bookings, marked finance required.
select pg_temp.act_as((select sc from ctx), '00000000-0000-4000-8000-00000000f003');
insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, quotation_id,
  assigned_user_id, booking_number, status, booking_amount, total_value, finance_required, exchange_required,
  expected_delivery_date, variant_id, color)
select b.organization_id, b.branch_id, b.team_id, b.customer_id, b.lead_id, null, b.assigned_user_id,
  'BK-FINTEST-1', 'CONFIRMED', 25000, 1200000, true, false, current_date + 5, b.variant_id, b.color
from public.bookings b, ctx
where b.assigned_user_id = ctx.sc and b.branch_id = ctx.demo and b.deleted_at is null
order by b.created_at desc limit 1;
insert into t select 'booking', to_jsonb(b.id) from public.bookings b, ctx
where b.organization_id = ctx.org and b.booking_number = 'BK-FINTEST-1';
insert into t select 'case', to_jsonb(c.id) from public.finance_cases c
where c.booking_id = (select (v #>> '{}')::uuid from t where k = 'booking');
select pg_temp.expect((select count(*) from t where k = 'case') = 1, 'booking with finance required opens a case');
select pg_temp.expect((select status = 'DOCUMENTS_PENDING' and assigned_user_id is null from public.finance_cases
  where id = (select (v #>> '{}')::uuid from t where k = 'case')), 'case starts in Documents pending, unassigned');
select pg_temp.expect((select count(*) >= 5 from public.finance_case_documents
  where finance_case_id = (select (v #>> '{}')::uuid from t where k = 'case') and superseded_at is null and required),
  'the salaried document checklist is written');
select pg_temp.expect(exists (select 1 from public.notifications n, ctx where n.user_id = ctx.exe
  and n.resource_id = (select (v #>> '{}')::uuid from t where k = 'case')), 'the branch Finance desk is told');


-- ------------------------------------------------------------------ the executive takes it
select pg_temp.act_as((select exe from ctx), '00000000-0000-4000-8000-00000000f002');
select pg_temp.expect((public.get_finance_case_page('UNASSIGNED', null, null, null, 'BK-FINTEST-1') ->> 'total')::int = 1,
  'executive sees it in Unassigned');
select pg_temp.expect_error(format('select public.update_finance_loan(%L, 1, %L)',
  (select v #>> '{}' from t where k = 'case'), '{"loan_amount": 900000}'),
  'FINANCE_CASE_NOT_YOURS', 'executive cannot work a case before taking it');
select pg_temp.expect_error(format('select public.update_finance_case_work(%L, 1, %L, null, %L)',
  (select v #>> '{}' from t where k = 'case'), 'ASSIGN', (select exe from ctx)),
  'FINANCE_LEAD_REQUIRED', 'executive cannot assign');
select pg_temp.expect_error(format('select public.update_finance_case_work(%L, 99, %L)',
  (select v #>> '{}' from t where k = 'case'), 'TAKE'),
  'FINANCE_CASE_VERSION_CONFLICT', 'stale version is refused');
insert into t select 'take', public.update_finance_case_work((select (v #>> '{}')::uuid from t where k = 'case'),
  (select version from public.finance_cases where id = (select (v #>> '{}')::uuid from t where k = 'case')), 'TAKE');
select pg_temp.expect((select (v ->> 'assigned_user_id')::uuid = (select exe from ctx) from t where k = 'take'),
  'executive takes the case');
select pg_temp.expect((public.get_finance_case_page('MINE', null, null, null, 'BK-FINTEST-1') ->> 'total')::int = 1,
  'it is now in My cases');

-- Loan figures; EMI is worked out.
insert into t select 'loan', public.update_finance_loan((select (v #>> '{}')::uuid from t where k = 'case'),
  (select (v ->> 'version')::bigint from t where k = 'take'),
  '{"loan_amount": 900000, "down_payment": 300000, "tenure_months": 60, "interest_rate": 9.5,
    "monthly_income": 80000, "existing_emi": 10000, "credit_score": 760, "employer_name": "Infosys",
    "has_co_applicant": true, "co_applicant_name": "Spouse", "co_applicant_relation": "Wife"}');
select pg_temp.expect((select emi between 18000 and 19500 from public.finance_cases
  where id = (select (v #>> '{}')::uuid from t where k = 'case')), 'EMI is calculated (about 18,900 a month)');
select pg_temp.expect((select count(*) > 0 from public.finance_case_documents
  where finance_case_id = (select (v #>> '{}')::uuid from t where k = 'case') and applicant_role = 'CO_APPLICANT'
    and superseded_at is null), 'adding a co-applicant adds their documents');
select pg_temp.expect((public.get_finance_case_detail((select (v #>> '{}')::uuid from t where k = 'case'))
  #>> '{loan,foir_percent}')::numeric between 30 and 40, 'FOIR is shown');
select pg_temp.expect((public.get_finance_case_detail((select (v #>> '{}')::uuid from t where k = 'case')) -> 'payout') = 'null'::jsonb,
  'executive never sees payout');
select pg_temp.expect_error(format('select public.update_finance_loan(%L, %s, %L)',
  (select v #>> '{}' from t where k = 'case'),
  (select version from public.finance_cases where id = (select (v #>> '{}')::uuid from t where k = 'case')),
  '{"credit_score": "abc"}'), 'INVALID_FINANCE_LOAN', 'bad loan figures are refused');

-- Applying before documents needs a reason.
insert into t select 'lender', to_jsonb(l.id) from public.finance_lenders l, ctx
where l.organization_id = ctx.org and l.active and l.deleted_at is null order by l.name limit 1;
insert into t select 'lender2', to_jsonb(l.id) from public.finance_lenders l, ctx
where l.organization_id = ctx.org and l.active and l.deleted_at is null order by l.name offset 1 limit 1;
select pg_temp.expect((select count(*) from t where k in ('lender', 'lender2')) = 2, 'two lenders exist');
select pg_temp.expect_error(format('select public.save_finance_application(%L, null, null, %L)',
  (select v #>> '{}' from t where k = 'case'), json_build_object('lender_id', (select v #>> '{}' from t where k = 'lender'))),
  'FINANCE_DOCUMENTS_INCOMPLETE', 'applying needs the documents first');

-- ------------------------------------------------------------------ documents
insert into public.object_files (organization_id, branch_id, resource_type, resource_id, bucket, object_key,
  mime_type, size_bytes, checksum, uploaded_by, original_file_name)
select ctx.org, ctx.demo, 'finance_case', (select (v #>> '{}')::uuid from t where k = 'case'), 'gdm-dev',
  'test/finance/' || gen_random_uuid() || '.pdf', 'application/pdf', 1000, repeat('a', 64), ctx.sc, 'pan.pdf' from ctx;
insert into t select 'file', to_jsonb(id) from public.object_files
where resource_id = (select (v #>> '{}')::uuid from t where k = 'case') order by created_at desc limit 1;

-- The Sales Consultant may upload to the booking's case and see its status.
select pg_temp.act_as((select sc from ctx), '00000000-0000-4000-8000-00000000f003');
select pg_temp.expect(public.authorize_object_action((select org from ctx), (select demo from ctx), 'finance_case',
  (select (v #>> '{}')::uuid from t where k = 'case'), 'UPLOAD'), 'Sales Consultant may upload to their booking''s case');
select pg_temp.expect(jsonb_array_length(public.get_booking_finance((select (v #>> '{}')::uuid from t where k = 'booking'))) = 1,
  'Sales Consultant sees the finance card');
select pg_temp.expect((public.get_booking_finance((select (v #>> '{}')::uuid from t where k = 'booking')) -> 0 ->> 'branch_id')::uuid
    = (select branch_id from public.finance_cases where id = (select (v #>> '{}')::uuid from t where k = 'case')),
  'the finance card carries the branch its uploads go to');
insert into t select 'doc', to_jsonb(d.id) from public.finance_case_documents d
where d.finance_case_id = (select (v #>> '{}')::uuid from t where k = 'case') and d.applicant_role = 'APPLICANT'
  and d.superseded_at is null and d.required order by d.sort_order limit 1;
insert into t select 'attach', public.set_finance_document((select (v #>> '{}')::uuid from t where k = 'doc'), 1, 'ATTACH',
  (select (v #>> '{}')::uuid from t where k = 'file'));
select pg_temp.expect((select v ->> 'status' = 'RECEIVED' from t where k = 'attach'), 'Sales Consultant attaches a document');
select pg_temp.expect_error(format('select public.set_finance_document(%L, 2, %L)',
  (select v #>> '{}' from t where k = 'doc'), 'VERIFY'), 'FINANCE_CASE_NOT_YOURS', 'Sales Consultant cannot verify');
select pg_temp.expect_error(format('select public.update_finance_case_work(%L, 1, %L)',
  (select v #>> '{}' from t where k = 'case'), 'TAKE'), 'FINANCE_PERMISSION_REQUIRED', 'Sales Consultant cannot work the case');
select pg_temp.expect_error(format('select public.update_operational_case(%L, %L::uuid, 1, %L, %L::jsonb, null, gen_random_uuid())',
  'FINANCE', (select v #>> '{}' from t where k = 'case'), 'APPROVED', '{}'), 'USE_FINANCE_DESK',
  'the old operations desk cannot change a Finance case');

-- The executive verifies, rejects one, marks the rest seen in person.
select pg_temp.act_as((select exe from ctx), '00000000-0000-4000-8000-00000000f002');
select pg_temp.expect(exists (select 1 from public.notifications n, ctx where n.user_id = ctx.exe
  and n.event_type like '%document_uploaded%'), 'the executive is told about the upload');
select public.set_finance_document((select (v #>> '{}')::uuid from t where k = 'doc'), 2, 'VERIFY');
insert into t select 'doc2', to_jsonb(d.id) from public.finance_case_documents d
where d.finance_case_id = (select (v #>> '{}')::uuid from t where k = 'case') and d.status = 'MISSING'
  and d.superseded_at is null and d.required order by d.applicant_role, d.sort_order limit 1;
select public.set_finance_document((select (v #>> '{}')::uuid from t where k = 'doc2'), 1, 'REJECT', null, 'Photo is blurred');
select pg_temp.expect(exists (select 1 from public.notifications n, ctx where n.user_id = ctx.sc
  and n.event_type = 'finance.document_rejected'), 'Sales Consultant is told a document was rejected');
select pg_temp.expect_error(format('select public.set_finance_document(%L, 2, %L)',
  (select v #>> '{}' from t where k = 'doc2'), 'WAIVE'), 'FINANCE_LEAD_REQUIRED', 'executive cannot waive a document');
select count(*) from (
  select public.set_finance_document(d.id, d.version, 'SEEN_OFFLINE')
  from public.finance_case_documents d
  where d.finance_case_id = (select (v #>> '{}')::uuid from t where k = 'case') and d.superseded_at is null
    and d.required and d.status in ('MISSING', 'REJECTED')) done;
select pg_temp.expect(not exists (select 1 from public.finance_case_documents d
  where d.finance_case_id = (select (v #>> '{}')::uuid from t where k = 'case') and d.superseded_at is null
    and d.required and d.status in ('MISSING', 'REJECTED')), 'every required document is in');
select pg_temp.expect((public.log_finance_customer_message((select (v #>> '{}')::uuid from t where k = 'case'),
  'DOCUMENTS', 'WHATSAPP', 'PREVIEW') ->> 'message') like '%all documents are in%', 'documents message reads right');

-- ------------------------------------------------------------------ two lenders
insert into t select 'app1', public.save_finance_application((select (v #>> '{}')::uuid from t where k = 'case'), null, null,
  json_build_object('lender_id', (select v #>> '{}' from t where k = 'lender'), 'application_number', 'APP-1')::jsonb);
insert into t select 'app2', public.save_finance_application((select (v #>> '{}')::uuid from t where k = 'case'), null, null,
  json_build_object('lender_id', (select v #>> '{}' from t where k = 'lender2'), 'application_number', 'APP-2')::jsonb);
select pg_temp.expect((select status = 'APPLICATION_SUBMITTED' from public.finance_cases
  where id = (select (v #>> '{}')::uuid from t where k = 'case')), 'case moves to Application submitted');
select pg_temp.expect_error(format('select public.save_finance_application(%L, null, null, %L)',
  (select v #>> '{}' from t where k = 'case'), json_build_object('lender_id', (select v #>> '{}' from t where k = 'lender'))),
  'FINANCE_APPLICATION_EXISTS', 'one live application per lender');
insert into t select 'app1edit', public.save_finance_application((select (v #>> '{}')::uuid from t where k = 'case'),
  (select (v ->> 'application_id')::uuid from t where k = 'app1'), 1,
  json_build_object('lender_id', (select v #>> '{}' from t where k = 'lender'), 'application_number', 'APP-1A',
    'requested_amount', 900000)::jsonb);
select pg_temp.expect((select application_number = 'APP-1A' and requested_amount = 900000 and version = 2
    and lender_name = (select name from public.finance_lenders where id = (select (v #>> '{}')::uuid from t where k = 'lender'))
  from public.finance_applications where id = (select (v ->> 'application_id')::uuid from t where k = 'app1')),
  'an open application can be edited and keeps its lender');
select pg_temp.expect_error(format('select public.save_finance_application(%L, %L, 1, %L)',
  (select v #>> '{}' from t where k = 'case'), (select v ->> 'application_id' from t where k = 'app1'),
  json_build_object('lender_id', (select v #>> '{}' from t where k = 'lender'), 'application_number', 'APP-1B')),
  'FINANCE_APPLICATION_VERSION_CONFLICT', 'editing an application with an old version is refused');
insert into t select 'q', public.update_finance_application((select (v ->> 'application_id')::uuid from t where k = 'app1'), 2,
  'QUERY', '{"text": "Need 3 more months bank statement"}');
select pg_temp.expect((select status = 'QUERY_RAISED' from public.finance_cases
  where id = (select (v #>> '{}')::uuid from t where k = 'case')), 'a lender query moves the case to Query raised');
select pg_temp.expect(exists (select 1 from public.notifications n, ctx where n.user_id = ctx.sc
  and n.event_type = 'finance.query'), 'Sales Consultant is told about the query');
select public.update_finance_application((select (v ->> 'application_id')::uuid from t where k = 'app1'), 3, 'QUERY_ANSWERED');
select public.update_finance_application((select (v ->> 'application_id')::uuid from t where k = 'app1'), 4, 'APPROVE',
  '{"sanctioned_amount": 880000, "interest_rate": 9.25, "tenure_months": 60, "processing_fee": 4999}');
select public.update_finance_application((select (v ->> 'application_id')::uuid from t where k = 'app2'), 1, 'REJECT',
  '{"text": "Low credit history"}');
select pg_temp.expect_error(format('select public.update_finance_application(%L, 1, %L, %L)',
  (select v ->> 'application_id' from t where k = 'app2'), 'APPROVE', '{"sanctioned_amount": 1}'),
  'FINANCE_APPLICATION_VERSION_CONFLICT', 'a decided application cannot be changed with an old version');
select pg_temp.expect_error(format('select public.save_finance_application(%L, %L, 2, %L)',
  (select v #>> '{}' from t where k = 'case'), (select v ->> 'application_id' from t where k = 'app2'),
  json_build_object('lender_id', (select v #>> '{}' from t where k = 'lender2'), 'application_number', 'APP-2B')),
  'FINANCE_APPLICATION_CLOSED', 'a rejected application cannot be edited');
select pg_temp.expect((public.log_finance_customer_message((select (v #>> '{}')::uuid from t where k = 'case'),
  'OFFERS', 'WHATSAPP', 'PREVIEW') ->> 'message') like '%9.25%', 'offer comparison message lists the approved offer');
insert into t select 'chosen', public.choose_finance_application((select (v #>> '{}')::uuid from t where k = 'case'),
  (select version from public.finance_cases where id = (select (v #>> '{}')::uuid from t where k = 'case')),
  (select (v ->> 'application_id')::uuid from t where k = 'app1'));
select pg_temp.expect((select v ->> 'status' = 'APPROVED' from t where k = 'chosen'), 'choosing the offer approves the case');
select pg_temp.expect(not app_private.booking_finance_cleared((select (v #>> '{}')::uuid from t where k = 'booking')),
  'approved is not yet cleared for delivery');

-- ------------------------------------------------------------------ DO, disbursement, payment
insert into t select 'do', public.record_finance_do((select (v #>> '{}')::uuid from t where k = 'case'),
  (select version from public.finance_cases where id = (select (v #>> '{}')::uuid from t where k = 'case')),
  'DO-778', 880000, current_date, null, null);
select pg_temp.expect((select v ->> 'status' = 'DO_RECEIVED' from t where k = 'do'), 'DO received');
select pg_temp.expect(app_private.booking_finance_cleared((select (v #>> '{}')::uuid from t where k = 'booking')),
  'DO received clears finance for delivery');
select pg_temp.expect((select hypothecation_bank is not null from public.finance_cases
  where id = (select (v #>> '{}')::uuid from t where k = 'case')), 'hypothecation bank is recorded for RTO');
insert into t select 'paid', public.record_finance_disbursement((select (v #>> '{}')::uuid from t where k = 'case'),
  (select version from public.finance_cases where id = (select (v #>> '{}')::uuid from t where k = 'case')),
  880000, now(), 'UTR123', '00000000-0000-4000-8000-0000000fa001');
select pg_temp.expect((select (v ->> 'posted')::numeric > 0 from t where k = 'paid'), 'disbursement posts a booking payment');
select pg_temp.expect((select payment_mode = 'FINANCE_DISBURSEMENT' from public.booking_payments
  where id = (select (v ->> 'payment_id')::uuid from t where k = 'paid')), 'it is a finance disbursement payment');
select pg_temp.expect((select (v ->> 'replayed')::boolean from (select public.record_finance_disbursement(
  (select (v #>> '{}')::uuid from t where k = 'case'), 1, 880000, now(), 'UTR123',
  '00000000-0000-4000-8000-0000000fa001') as v) r), 'replaying the same disbursement does nothing');
select pg_temp.expect((select count(*) = 1 from public.booking_payments
  where booking_id = (select (v #>> '{}')::uuid from t where k = 'booking') and payment_mode = 'FINANCE_DISBURSEMENT'),
  'only one payment is posted');
select pg_temp.expect_error(format('select public.update_finance_loan(%L, %s, %L)',
  (select v #>> '{}' from t where k = 'case'),
  (select version from public.finance_cases where id = (select (v #>> '{}')::uuid from t where k = 'case')),
  '{"loan_amount": 1}'), 'FINANCE_CASE_CLOSED', 'a disbursed case is closed for edits');
select pg_temp.expect_error(format('select public.record_finance_payout(%L, 1, 8800, null, null, null)',
  (select v #>> '{}' from t where k = 'case')), 'FINANCE_LEAD_REQUIRED', 'executive cannot record payout');
select pg_temp.expect_error($$select public.request_report_export('FINANCE_PAYOUT', null, gen_random_uuid(), 'CSV')$$,
  'REPORT_EXPORT_PERMISSION_REQUIRED', 'executive cannot export the payout report');
select pg_temp.expect((public.request_report_export('FINANCE_CASE_REGISTER', null, gen_random_uuid(), 'CSV') ->> 'id') is not null,
  'executive can export the case register');
select pg_temp.expect((public.get_finance_performance() #>> '{kpis,disbursed}')::int >= 1, 'My Performance counts the disbursal');
select pg_temp.expect_error($$select public.get_finance_activity_log()$$, 'FINANCE_LEAD_REQUIRED',
  'executive has no Activity Log');
select pg_temp.expect(jsonb_array_length(public.get_booking_finance(null,
  (select customer_id from public.finance_cases where id = (select (v #>> '{}')::uuid from t where k = 'case')))) >= 1,
  'finance shows on the customer');

-- ------------------------------------------------------------------ manager
select pg_temp.act_as((select mgr from ctx), '00000000-0000-4000-8000-00000000f001');
select public.record_finance_payout((select (v #>> '{}')::uuid from t where k = 'case'), 1, 8800, 8800, current_date, 'PO-1');
select pg_temp.expect((public.get_finance_case_detail((select (v #>> '{}')::uuid from t where k = 'case')) #>> '{payout,received}')::numeric = 8800,
  'manager records and sees payout');
select pg_temp.expect((public.get_finance_activity_log('MONEY') ->> 'total')::int >= 2, 'manager sees the money trail');
select pg_temp.expect(jsonb_typeof(public.get_finance_dashboard() -> 'team') = 'array', 'manager dashboard has team load');
select pg_temp.expect((public.get_finance_lenders() #>> '{rows,0,payout_percent}') is not null, 'manager sees lender payout %');
select pg_temp.expect((public.request_report_export('FINANCE_PAYOUT', null, gen_random_uuid(), 'CSV') ->> 'id') is not null,
  'manager can export the payout report');
insert into t select 'lender_new', public.save_finance_lender(null, null,
  '{"name": "Test Finance Ltd", "lender_type": "NBFC", "payout_percent": 1.25}');
select pg_temp.expect_error($$select public.save_finance_lender(null, null, '{"name": "test finance ltd"}')$$,
  'FINANCE_LENDER_EXISTS', 'lender names are unique');

-- Bulk assign and reassign of another case in the branch.
insert into t select 'other', to_jsonb(c.id) from public.finance_cases c, ctx
where c.organization_id = ctx.org and c.branch_id = ctx.demo and c.status = 'DOCUMENTS_PENDING'
  and c.id <> (select (v #>> '{}')::uuid from t where k = 'case') limit 1;
select pg_temp.expect((public.assign_finance_cases(array[(select (v #>> '{}')::uuid from t where k = 'other')],
  (select exe from ctx)) ->> 'assigned')::int = 1, 'manager bulk-assigns a case');

-- Another branch's case is out of reach (the demo Finance Manager never covers Mysuru; the
-- Executive covers Bengaluru Demo only, so Whitefield is out of reach for them).
insert into t select 'myscase', to_jsonb(c.id) from public.finance_cases c, ctx
where c.organization_id = ctx.org and c.branch_id = ctx.mys limit 1;
select pg_temp.expect_error(format('select public.get_finance_case_detail(%L)', (select v #>> '{}' from t where k = 'myscase')),
  'FINANCE_CASE_NOT_FOUND', 'a case in another branch is not found');
insert into t select 'wfcase', to_jsonb(c.id) from public.finance_cases c, ctx
where c.organization_id = ctx.org and c.branch_id = ctx.wf limit 1;
select pg_temp.act_as((select exe from ctx), '00000000-0000-4000-8000-00000000f002');
select pg_temp.expect_error(format('select public.get_finance_case_detail(%L)', (select v #>> '{}' from t where k = 'wfcase')),
  'FINANCE_CASE_NOT_FOUND', 'the executive cannot open a case outside their branch');
select pg_temp.act_as((select mgr from ctx), '00000000-0000-4000-8000-00000000f001');

-- Someone outside Finance.
select pg_temp.act_as((select inv from ctx), '00000000-0000-4000-8000-00000000f004');
select pg_temp.expect_error($$select public.get_finance_case_page()$$, 'FINANCE_PERMISSION_REQUIRED',
  'Inventory cannot open the Finance desk');

-- ------------------------------------------------------------------ booking changes
select pg_temp.act_as((select sc from ctx), '00000000-0000-4000-8000-00000000f003');
insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, assigned_user_id,
  booking_number, status, booking_amount, total_value, finance_required, exchange_required, variant_id)
select organization_id, branch_id, team_id, customer_id, lead_id, assigned_user_id, 'BK-FINTEST-2', 'CONFIRMED',
  25000, 1000000, true, false, variant_id
from public.bookings where id = (select (v #>> '{}')::uuid from t where k = 'booking');
update public.bookings set status = 'CANCELLED' where booking_number = 'BK-FINTEST-2'
  and organization_id = (select org from ctx);
select pg_temp.expect((select c.status = 'CANCELLED' and c.close_reason = 'Booking cancelled' from public.finance_cases c
  join public.bookings b on b.id = c.booking_id where b.booking_number = 'BK-FINTEST-2' and b.organization_id = (select org from ctx)),
  'cancelling the booking cancels its finance case');
insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, assigned_user_id,
  booking_number, status, booking_amount, total_value, finance_required, exchange_required, variant_id)
select organization_id, branch_id, team_id, customer_id, lead_id, assigned_user_id, 'BK-FINTEST-3', 'CONFIRMED',
  25000, 1000000, false, false, variant_id
from public.bookings where id = (select (v #>> '{}')::uuid from t where k = 'booking');
update public.bookings set finance_required = true where booking_number = 'BK-FINTEST-3' and organization_id = (select org from ctx);
select pg_temp.expect(exists (select 1 from public.finance_cases c join public.bookings b on b.id = c.booking_id
  where b.booking_number = 'BK-FINTEST-3' and c.status = 'DOCUMENTS_PENDING'), 'switching finance on opens a case');
update public.bookings set finance_required = false where booking_number = 'BK-FINTEST-3' and organization_id = (select org from ctx);
select pg_temp.expect(exists (select 1 from public.finance_cases c join public.bookings b on b.id = c.booking_id
  where b.booking_number = 'BK-FINTEST-3' and c.status = 'CANCELLED'), 'switching finance off cancels a case not yet approved');
update public.bookings set finance_required = true where booking_number = 'BK-FINTEST-3' and organization_id = (select org from ctx);
select pg_temp.expect(exists (select 1 from public.finance_cases c join public.bookings b on b.id = c.booking_id
  where b.booking_number = 'BK-FINTEST-3' and c.status = 'DOCUMENTS_PENDING'), 'switching it back on reopens the same case');

-- ------------------------------------------------------------------ audit trail
select pg_temp.expect((select count(distinct action) >= 10 from public.audit_logs
  where resource_type = 'finance_case' and resource_id = (select v #>> '{}' from t where k = 'case')),
  'every step is in the audit trail');
select pg_temp.expect((select count(*) >= 5 from public.activities
  where activity_type like 'FINANCE\_%' and metadata ->> 'finance_case_id' = (select v #>> '{}' from t where k = 'case')),
  'the customer timeline shows the finance steps');

rollback;
