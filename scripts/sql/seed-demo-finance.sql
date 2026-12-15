-- Demo data for the Finance desk, "Go Digital Demo Motors (Test Only)" only.
-- Undo with scripts/sql/unseed-demo-finance.sql.
--
-- Before changing a case the seed writes one finance_case_events row (event 'demo_seed') holding
-- the case, its applications, its booking's expected delivery date and whether it had documents
-- or a payout row; the unseed restores from that snapshot. Everything else it adds is marked
-- "[demo-seed]" (schemes, timeline events) or "DEMO-" (payout references). Run it once; a second run
-- stops with "already seeded".
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/seed-demo-finance.sql
--
-- Lender names are cleaned up and not put back by the unseed: "Browser QA Finance" (left by an
-- old browser test) becomes "Kotak Mahindra Prime", and the unused "Demo Finance Bank" becomes
-- "Mahindra Finance".

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Whitefield Showroom') as wf,
  (select id from public.profiles where email = 'finance-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'finance-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'client-admin@demo.go-digital.invalid') as admin
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

do $check$
begin
  if (select count(*) from ctx where org is not null and demo is not null and wf is not null
        and mgr is not null and exe is not null and admin is not null) <> 1 then
    raise exception 'Demo organization, branches or demo users not found';
  end if;
  if exists (select 1 from public.finance_case_events event_row, ctx
             where event_row.organization_id = ctx.org and event_row.event = 'demo_seed') then
    raise exception 'Finance demo data is already seeded; run unseed-demo-finance.sql first';
  end if;
end;
$check$;

-- 1. The Finance Manager covers two showrooms (Bengaluru Demo + Whitefield), set through the
--    Client Admin's user administration RPC so it is checked and audited like a UI change. The
--    Finance Executive keeps Bengaluru Demo only.
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.update_tenant_user_administration(
  ctx.admin, ctx.mgr, profile_row.version, profile_row.full_name, profile_row.phone, profile_row.employee_id,
  assignment_row.role_id, 'SELECTED_BRANCHES', null, array[ctx.demo, ctx.wf], '{}'::uuid[], true,
  profile_row.mfa_required, gen_random_uuid(), 'USER_ADMIN')
from ctx
join public.profiles profile_row on profile_row.id = ctx.mgr
join public.user_role_assignments assignment_row on assignment_row.user_id = ctx.mgr and assignment_row.active
where assignment_row.data_scope::text = 'ONE_BRANCH';
select set_config('request.jwt.claims', '', true);

-- 2. Lenders: tidy names and types, payout % (Finance Manager only), schemes.
update public.finance_lenders lender_row set name = 'Kotak Mahindra Prime', lender_type = 'NBFC',
  version = lender_row.version + 1, updated_at = now()
from ctx where lender_row.organization_id = ctx.org and lender_row.name = 'Browser QA Finance';
update public.finance_applications application_row set lender_name = 'Kotak Mahindra Prime'
from ctx where application_row.organization_id = ctx.org and application_row.lender_name = 'Browser QA Finance';
update public.finance_lenders lender_row set name = 'Mahindra Finance', lender_type = 'NBFC',
  version = lender_row.version + 1, updated_at = now()
from ctx where lender_row.organization_id = ctx.org and lender_row.name = 'Demo Finance Bank';
update public.finance_lenders lender_row set lender_type = 'NBFC', version = lender_row.version + 1, updated_at = now()
from ctx where lender_row.organization_id = ctx.org and lender_row.name in ('Bajaj Finance', 'Tata Capital')
  and lender_row.lender_type <> 'NBFC';
update public.finance_lenders lender_row set contact_name = coalesce(lender_row.contact_name, seed.contact),
  contact_phone = coalesce(lender_row.contact_phone, seed.phone), updated_at = now()
from ctx, (values
  ('SBI', 'Ramesh Iyer', '+919800000101'), ('HDFC Bank', 'Priya Nair', '+919800000102'),
  ('ICICI Bank', 'Arjun Rao', '+919800000103'), ('Axis Bank', 'Sneha Kulkarni', '+919800000104'),
  ('Bajaj Finance', 'Vikram Shetty', '+919800000105'), ('Tata Capital', 'Meera Pillai', '+919800000106'),
  ('Kotak Mahindra Prime', 'Karthik Menon', '+919800000107'), ('Mahindra Finance', 'Divya Hegde', '+919800000108')
) as seed(name, contact, phone)
where lender_row.organization_id = ctx.org and lender_row.name = seed.name;

insert into public.finance_lender_payouts (lender_id, organization_id, payout_percent, updated_by, updated_at)
select lender_row.id, ctx.org, seed.percent, ctx.mgr, now()
from ctx
join public.finance_lenders lender_row on lender_row.organization_id = ctx.org
join (values ('SBI', 0.60), ('HDFC Bank', 0.90), ('ICICI Bank', 0.80), ('Axis Bank', 0.85),
  ('Bajaj Finance', 1.25), ('Tata Capital', 1.10), ('Kotak Mahindra Prime', 1.00), ('Mahindra Finance', 1.20)
) as seed(name, percent) on seed.name = lender_row.name
on conflict (lender_id) do update set payout_percent = excluded.payout_percent, updated_by = excluded.updated_by,
  updated_at = now();

insert into public.finance_lender_schemes (organization_id, lender_id, name, interest_rate, max_tenure_months,
  valid_until, notes, created_by)
select ctx.org, lender_row.id, seed.scheme, seed.rate, seed.tenure, current_date + seed.days, '[demo-seed]', ctx.mgr
from ctx
join public.finance_lenders lender_row on lender_row.organization_id = ctx.org
join (values
  ('SBI', 'SBI Car Loan — Regular', 8.85, 84, 120), ('SBI', 'SBI Green Car Loan (EV)', 8.60, 96, 120),
  ('HDFC Bank', 'HDFC New Car Loan', 9.20, 84, 90), ('HDFC Bank', 'HDFC Year-end Offer', 8.99, 60, 15),
  ('ICICI Bank', 'ICICI Car Loan', 9.25, 84, 90), ('Axis Bank', 'Axis Car Loan', 9.30, 84, 90),
  ('Axis Bank', 'Axis Festive Offer (ended)', 8.75, 60, -10),
  ('Bajaj Finance', 'Bajaj Self-employed Plan', 10.50, 60, 60), ('Tata Capital', 'Tata Capital Car Loan', 10.25, 72, 60),
  ('Kotak Mahindra Prime', 'Kotak Prime Flexi EMI', 9.75, 84, 60),
  ('Mahindra Finance', 'Mahindra Rural Car Loan', 11.00, 60, 60)
) as seed(lender, scheme, rate, tenure, days) on seed.lender = lender_row.name
where not exists (select 1 from public.finance_lender_schemes scheme_row
                  where scheme_row.lender_id = lender_row.id and scheme_row.name = seed.scheme);

-- 3. Snapshot every case of the demo organization before changing it.
create temp table seeded on commit drop as
select case_row.id, case_row.status, case_row.branch_id, booking_row.id as booking_id,
  (row_number() over (partition by case_row.status order by case_row.created_at, case_row.id))::integer as rn
from public.finance_cases case_row
join public.bookings booking_row on booking_row.id = case_row.booking_id, ctx
where case_row.organization_id = ctx.org and case_row.deleted_at is null;

insert into public.finance_case_events (organization_id, finance_case_id, event, actor_id, note, metadata)
select ctx.org, case_row.id, 'demo_seed', null, '[demo-seed] snapshot',
  jsonb_build_object(
    'case', to_jsonb(case_row),
    'apps', coalesce((select jsonb_agg(to_jsonb(application_row)) from public.finance_applications application_row
                      where application_row.finance_case_id = case_row.id), '[]'::jsonb),
    'expected_delivery_date', booking_row.expected_delivery_date,
    'had_docs', exists (select 1 from public.finance_case_documents where finance_case_id = case_row.id),
    'had_payout', exists (select 1 from public.finance_case_payouts where finance_case_id = case_row.id))
from seeded
join public.finance_cases case_row on case_row.id = seeded.id
join public.bookings booking_row on booking_row.id = seeded.booking_id, ctx;

-- 4. Loan details and eligibility where the old desk left them empty.
update public.finance_cases case_row set
  loan_amount = coalesce(case_row.loan_amount,
    round(case_row.on_road_price * (0.70 + (seeded.rn % 4) * 0.05) / 1000) * 1000),
  tenure_months = coalesce(case_row.tenure_months, (array[36, 48, 60, 60, 72, 84])[1 + seeded.rn % 6]),
  interest_rate = coalesce(case_row.interest_rate, 8.75 + (seeded.rn % 7) * 0.25),
  credit_score = coalesce(case_row.credit_score, 680 + (seeded.rn * 37) % 140),
  monthly_income = coalesce(case_row.monthly_income, 60000 + (seeded.rn * 9000) % 140000),
  existing_emi = coalesce(case_row.existing_emi, ((seeded.rn * 3500) % 22000)::numeric),
  employer_name = coalesce(case_row.employer_name, (array['Infosys', 'Wipro', 'Bosch India', 'Own business',
    'Karnataka Govt.', 'Accenture', 'Biocon'])[1 + seeded.rn % 7])
from seeded where seeded.id = case_row.id and case_row.on_road_price is not null;

update public.finance_cases case_row set
  down_payment = coalesce(case_row.down_payment, case_row.on_road_price - case_row.loan_amount),
  processing_fee = coalesce(case_row.processing_fee, round(case_row.loan_amount * 0.005)),
  emi = coalesce(case_row.emi, round(case_row.loan_amount * (case_row.interest_rate / 1200)
    * power(1 + case_row.interest_rate / 1200, case_row.tenure_months)
    / (power(1 + case_row.interest_rate / 1200, case_row.tenure_months) - 1))),
  version = case_row.version + 1, updated_at = now()
from seeded where seeded.id = case_row.id and case_row.loan_amount is not null;

-- Approved applications carry the sanction the case now shows.
update public.finance_applications application_row set
  sanctioned_amount = coalesce(application_row.sanctioned_amount, case_row.loan_amount),
  interest_rate = coalesce(application_row.interest_rate, case_row.interest_rate),
  tenure_months = coalesce(application_row.tenure_months, case_row.tenure_months),
  emi = coalesce(application_row.emi, case_row.emi),
  processing_fee = coalesce(application_row.processing_fee, case_row.processing_fee),
  requested_amount = coalesce(application_row.requested_amount, case_row.loan_amount),
  application_number = coalesce(application_row.application_number,
    upper(left(regexp_replace(application_row.lender_name, '[^A-Za-z]', '', 'g'), 4)) || '-' || to_char(application_row.submitted_at, 'YYMM') || '-' || right(replace(application_row.id::text, '-', ''), 5)),
  decided_at = case when application_row.status in ('APPROVED', 'REJECTED') then coalesce(application_row.decided_at, application_row.submitted_at + interval '3 days') else application_row.decided_at end,
  version = application_row.version + 1, updated_at = now()
from seeded join public.finance_cases case_row on case_row.id = seeded.id
where application_row.finance_case_id = seeded.id;

update public.finance_cases case_row set chosen_application_id = (
    select application_row.id from public.finance_applications application_row
    where application_row.finance_case_id = case_row.id and application_row.status = 'APPROVED'
    order by application_row.decided_at desc nulls last limit 1)
from seeded where seeded.id = case_row.id and case_row.chosen_application_id is null
  and case_row.status in ('APPROVED', 'DO_RECEIVED', 'DISBURSED');

-- 5. Open cases get delivery dates spread over the next weeks (a few within 7 days, so "Needs action
--    now" lists real urgency rather than every case).
update public.bookings booking_row set expected_delivery_date = current_date + ((seeded.rn * 7) % 38 - 2),
  updated_at = now()
from seeded
where booking_row.id = seeded.booking_id
  and seeded.status in ('DOCUMENTS_PENDING', 'APPLICATION_SUBMITTED', 'UNDER_REVIEW', 'APPROVED')
  and (booking_row.expected_delivery_date is null or booking_row.expected_delivery_date < current_date + 3);

-- Open cases are due two days before delivery (the old desk left past due dates on every case) and
-- most saw recent work; one in five keeps its old activity, so "No movement for 3 days" shows too.
update public.finance_cases case_row set
  due_at = (booking_row.expected_delivery_date - 2)::timestamptz,
  last_activity_at = case when seeded.rn % 5 = 0 then case_row.last_activity_at
                          else now() - make_interval(hours => seeded.rn % 40) end
from seeded join public.bookings booking_row on booking_row.id = seeded.booking_id
where case_row.id = seeded.id
  and seeded.status in ('DOCUMENTS_PENDING', 'APPLICATION_SUBMITTED', 'UNDER_REVIEW', 'APPROVED')
  and booking_row.expected_delivery_date is not null;

-- 6. Who works what: the Executive gets half of the open Bengaluru Demo cases, six fresh ones are
--    left unassigned for "Not taken yet", the Manager keeps the rest.
update public.finance_cases case_row set
  assigned_user_id = case when seeded.status = 'DOCUMENTS_PENDING' and seeded.rn % 4 = 3 and seeded.rn <= 24 then null
                          else ctx.exe end,
  claimed_at = case when seeded.status = 'DOCUMENTS_PENDING' and seeded.rn % 4 = 3 and seeded.rn <= 24 then null
                    else coalesce(case_row.claimed_at, case_row.created_at + interval '2 hours') end,
  version = case_row.version + 1, updated_at = now()
from seeded, ctx
where seeded.id = case_row.id and case_row.branch_id = ctx.demo
  and ((seeded.status = 'DOCUMENTS_PENDING' and seeded.rn % 4 = 3 and seeded.rn <= 24)
       or (seeded.status not in ('CANCELLED', 'REJECTED') and seeded.rn % 2 = 0));

-- 7. Documents.
-- Cases past documents: the full checklist, seen in the original at the desk.
insert into public.finance_case_documents (organization_id, finance_case_id, document_type, document_type_id,
  applicant_role, required, sort_order, status, seen_offline, verified_by, verified_at, uploaded_at)
select ctx.org, case_row.id, type_row.name, type_row.id, 'APPLICANT', type_row.required, type_row.sort_order,
  'VERIFIED', true, coalesce(case_row.assigned_user_id, ctx.mgr), case_row.created_at + interval '1 day',
  case_row.created_at + interval '1 day'
from seeded
join public.finance_cases case_row on case_row.id = seeded.id
join public.finance_document_types type_row on type_row.organization_id = case_row.organization_id
  and type_row.applicant_type = case_row.applicant_type and type_row.active, ctx
where seeded.status <> 'DOCUMENTS_PENDING'
  and not exists (select 1 from public.finance_case_documents where finance_case_id = case_row.id);

-- Cases still collecting: a mix of complete, part-done (one rejected) and untouched checklists.
with ranked as (
  select document_row.id, seeded.rn, case_row.assigned_user_id,
    (row_number() over (partition by document_row.finance_case_id order by document_row.sort_order))::integer as dn
  from seeded
  join public.finance_cases case_row on case_row.id = seeded.id
  join public.finance_case_documents document_row on document_row.finance_case_id = case_row.id
    and document_row.superseded_at is null and document_row.status = 'MISSING'
  where seeded.status = 'DOCUMENTS_PENDING'
)
update public.finance_case_documents document_row set
  status = case when ranked.rn % 4 = 1 and ranked.dn = 3 then 'REJECTED' else 'VERIFIED' end,
  reject_reason = case when ranked.rn % 4 = 1 and ranked.dn = 3
                       then 'Copy is blurred — ask the customer for a clear scan' end,
  seen_offline = not (ranked.rn % 4 = 1 and ranked.dn = 3),
  verified_by = case when ranked.rn % 4 = 1 and ranked.dn = 3 then null else ranked.assigned_user_id end,
  verified_at = case when ranked.rn % 4 = 1 and ranked.dn = 3 then null else now() - interval '1 day' end,
  version = document_row.version + 1, updated_at = now()
from ranked
where ranked.id = document_row.id
  and ((ranked.rn % 4 = 0 and document_row.required)
       or (ranked.rn % 4 = 1 and ranked.dn <= 3)
       or (ranked.rn % 4 = 2 and ranked.dn <= 2));

update public.finance_cases case_row set documents_requested_at = now() - interval '2 days'
from seeded where seeded.id = case_row.id and seeded.status = 'DOCUMENTS_PENDING' and seeded.rn % 4 in (1, 2);

-- 8. Queries: five cases with a lender wait on the customer.
create temp table seeded_queries on commit drop as
select seeded.id as case_id, seeded.rn, (
    select application_row.id from public.finance_applications application_row
    where application_row.finance_case_id = seeded.id and application_row.status = 'UNDER_REVIEW' limit 1) as application_id
from seeded where seeded.status = 'UNDER_REVIEW' and seeded.rn <= 5;

update public.finance_applications application_row set status = 'QUERY_RAISED',
  query_text = (array['Need 3 more months of bank statement', 'Salary credit not visible — share salary account statement',
    'Address on Aadhaar differs from current address — need rent agreement', 'Co-applicant PAN required',
    'GST returns for the last 2 quarters'])[seeded_queries.rn],
  query_raised_at = now() - make_interval(days => seeded_queries.rn - 1), version = application_row.version + 1,
  updated_at = now()
from seeded_queries where seeded_queries.application_id = application_row.id;

update public.finance_cases case_row set status = 'QUERY_RAISED', version = case_row.version + 1, updated_at = now(),
  last_activity_at = now() - make_interval(days => seeded_queries.rn - 1)
from seeded_queries where seeded_queries.case_id = case_row.id and seeded_queries.application_id is not null;

insert into public.finance_case_events (organization_id, finance_case_id, event, from_status, to_status, actor_id, note)
select ctx.org, seeded_queries.case_id, 'status', 'UNDER_REVIEW', 'QUERY_RAISED', ctx.mgr, '[demo-seed] Lender raised a query'
from seeded_queries, ctx where seeded_queries.application_id is not null;

-- 9. DO received: four approved cases are cleared for delivery.
create temp table seeded_dos on commit drop as
select seeded.id as case_id, seeded.rn from seeded where seeded.status = 'APPROVED' and seeded.rn <= 4;

update public.finance_cases case_row set status = 'DO_RECEIVED',
  do_number = 'DO/' || to_char(current_date, 'YYMM') || '/' || lpad((4100 + seeded_dos.rn)::text, 5, '0'),
  do_amount = case_row.loan_amount, do_date = current_date - seeded_dos.rn,
  hypothecation_bank = (select application_row.lender_name from public.finance_applications application_row
                        where application_row.id = case_row.chosen_application_id),
  version = case_row.version + 1, updated_at = now(), last_activity_at = now() - make_interval(days => seeded_dos.rn)
from seeded_dos where seeded_dos.case_id = case_row.id and case_row.chosen_application_id is not null;

insert into public.finance_case_events (organization_id, finance_case_id, event, from_status, to_status, actor_id, note)
select ctx.org, seeded_dos.case_id, 'status', 'APPROVED', 'DO_RECEIVED', ctx.mgr, '[demo-seed] DO received from the bank'
from seeded_dos, ctx;

-- 10. Disbursed cases: UTR, hypothecation and payout (two of three received).
update public.finance_cases case_row set
  disbursement_utr = coalesce(case_row.disbursement_utr, 'UTR' || to_char(coalesce(case_row.disbursed_at, case_row.updated_at), 'YYMMDD') || lpad(seeded.rn::text, 6, '0')),
  hypothecation_bank = coalesce(case_row.hypothecation_bank, (select application_row.lender_name
    from public.finance_applications application_row where application_row.id = case_row.chosen_application_id)),
  do_number = coalesce(case_row.do_number, 'DO/' || lpad((3000 + seeded.rn)::text, 5, '0')),
  do_amount = coalesce(case_row.do_amount, case_row.disbursed_amount),
  do_date = coalesce(case_row.do_date, (coalesce(case_row.disbursed_at, case_row.updated_at) - interval '3 days')::date)
from seeded where seeded.id = case_row.id and seeded.status = 'DISBURSED';

insert into public.finance_case_payouts (finance_case_id, organization_id, payout_percent, payout_expected,
  payout_received, payout_received_at, payout_reference, updated_by, updated_at)
select case_row.id, ctx.org, payout_row.payout_percent,
  round(case_row.disbursed_amount * payout_row.payout_percent / 100, 2),
  case when seeded.rn % 3 <> 0 then round(case_row.disbursed_amount * payout_row.payout_percent / 100, 2) end,
  case when seeded.rn % 3 <> 0 then (coalesce(case_row.disbursed_at, case_row.updated_at) + interval '20 days')::date end,
  case when seeded.rn % 3 <> 0 then 'DEMO-PAY-' || lpad(seeded.rn::text, 4, '0') end,
  ctx.mgr, now()
from seeded
join public.finance_cases case_row on case_row.id = seeded.id
join public.finance_applications application_row on application_row.id = case_row.chosen_application_id
join public.finance_lender_payouts payout_row on payout_row.lender_id = application_row.lender_id, ctx
where seeded.status = 'DISBURSED' and case_row.disbursed_amount is not null
  and not exists (select 1 from public.finance_case_payouts where finance_case_id = case_row.id);

-- 11. Follow-ups on a few open cases: two overdue, the rest coming up.
update public.finance_cases case_row set
  next_followup_at = date_trunc('hour', now()) + make_interval(hours => (seeded.rn % 6) * 18 - 30),
  followup_note = (array['Call customer for pending documents', 'Check status with bank RM', 'Confirm down payment date',
    'Remind customer to sign loan agreement'])[1 + seeded.rn % 4]
from seeded
where seeded.id = case_row.id and seeded.status in ('DOCUMENTS_PENDING', 'APPLICATION_SUBMITTED', 'UNDER_REVIEW')
  and seeded.rn % 3 = 0 and case_row.next_followup_at is null;

commit;

select 'finance demo seeded' as result, count(*) as cases
from public.finance_case_events event_row
join public.organizations organization_row on organization_row.id = event_row.organization_id
where organization_row.name = 'Go Digital Demo Motors (Test Only)' and event_row.event = 'demo_seed';
