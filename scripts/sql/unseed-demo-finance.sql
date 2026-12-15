-- Removes what scripts/sql/seed-demo-finance.sql (and seed-demo-finance-history.sql) changed in "Go Digital Demo Motors (Test Only)",
-- restoring each case from the 'demo_seed' snapshot event the seed wrote before touching it.
-- Lender name clean-ups ("Kotak Mahindra Prime", "Mahindra Finance") stay.
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/unseed-demo-finance.sql

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.profiles where email = 'finance-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'client-admin@demo.go-digital.invalid') as admin
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

create temp table snapshots on commit drop as
select event_row.finance_case_id as case_id, event_row.metadata
from public.finance_case_events event_row, ctx
where event_row.organization_id = ctx.org and event_row.event = 'demo_seed';

-- Cases back to what they were.
update public.finance_cases case_row set
  status = saved.status, assigned_user_id = saved.assigned_user_id, claimed_at = saved.claimed_at,
  credit_score = saved.credit_score, monthly_income = saved.monthly_income, existing_emi = saved.existing_emi,
  employer_name = saved.employer_name, loan_amount = saved.loan_amount, down_payment = saved.down_payment,
  tenure_months = saved.tenure_months, interest_rate = saved.interest_rate, emi = saved.emi,
  processing_fee = saved.processing_fee, chosen_application_id = saved.chosen_application_id,
  do_number = saved.do_number, do_amount = saved.do_amount, do_date = saved.do_date,
  hypothecation_bank = saved.hypothecation_bank, disbursement_utr = saved.disbursement_utr,
  next_followup_at = saved.next_followup_at, followup_note = saved.followup_note,
  documents_requested_at = saved.documents_requested_at, last_activity_at = saved.last_activity_at,
  due_at = saved.due_at, disbursed_at = saved.disbursed_at, closed_at = saved.closed_at,
  version = case_row.version + 1, updated_at = now()
from snapshots, jsonb_populate_record(null::public.finance_cases, snapshots.metadata -> 'case') as saved
where case_row.id = snapshots.case_id;

-- Applications back to what they were.
update public.finance_applications application_row set
  status = saved.status, application_number = saved.application_number, requested_amount = saved.requested_amount,
  sanctioned_amount = saved.sanctioned_amount, interest_rate = saved.interest_rate,
  tenure_months = saved.tenure_months, emi = saved.emi, processing_fee = saved.processing_fee,
  query_text = saved.query_text, query_raised_at = saved.query_raised_at, decided_at = saved.decided_at,
  submitted_at = saved.submitted_at, query_resolved_at = saved.query_resolved_at,
  version = application_row.version + 1, updated_at = now()
from snapshots, jsonb_populate_recordset(null::public.finance_applications, snapshots.metadata -> 'apps') as saved
where application_row.id = saved.id;

-- Booking delivery dates.
update public.bookings booking_row set expected_delivery_date = (snapshots.metadata ->> 'expected_delivery_date')::date,
  updated_at = now()
from snapshots join public.finance_cases case_row on case_row.id = snapshots.case_id
where booking_row.id = case_row.booking_id
  and booking_row.expected_delivery_date is distinct from (snapshots.metadata ->> 'expected_delivery_date')::date;

-- Documents: checklists the seed added are removed; the ones it ticked go back to missing.
delete from public.finance_case_documents document_row using snapshots
where document_row.finance_case_id = snapshots.case_id and not (snapshots.metadata ->> 'had_docs')::boolean;
update public.finance_case_documents document_row set status = 'MISSING', seen_offline = false, reject_reason = null,
  verified_by = null, verified_at = null, version = document_row.version + 1, updated_at = now()
from snapshots
where document_row.finance_case_id = snapshots.case_id and (snapshots.metadata ->> 'had_docs')::boolean
  and document_row.object_file_id is null and document_row.status <> 'MISSING';

-- Payouts the seed added.
delete from public.finance_case_payouts payout_row using snapshots
where payout_row.finance_case_id = snapshots.case_id and not (snapshots.metadata ->> 'had_payout')::boolean;

-- Seed timeline rows and snapshots, and the history from seed-demo-finance-history.sql.
delete from public.finance_case_events event_row using ctx
where event_row.organization_id = ctx.org and (event_row.event = 'demo_seed' or event_row.note like '[demo-seed]%'
    or event_row.metadata ? 'demo_history');

-- Lender schemes and payout %.
delete from public.finance_lender_schemes scheme_row using ctx
where scheme_row.organization_id = ctx.org and scheme_row.notes = '[demo-seed]';
update public.finance_lender_payouts payout_row set payout_percent = 0, updated_at = now()
from ctx where payout_row.organization_id = ctx.org;

-- Finance Manager back to one showroom.
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.update_tenant_user_administration(
  ctx.admin, ctx.mgr, profile_row.version, profile_row.full_name, profile_row.phone, profile_row.employee_id,
  assignment_row.role_id, 'ONE_BRANCH', ctx.demo, '{}'::uuid[], '{}'::uuid[], true,
  profile_row.mfa_required, gen_random_uuid(), 'USER_ADMIN')
from ctx
join public.profiles profile_row on profile_row.id = ctx.mgr
join public.user_role_assignments assignment_row on assignment_row.user_id = ctx.mgr and assignment_row.active
where assignment_row.data_scope::text = 'SELECTED_BRANCHES';
select set_config('request.jwt.claims', '', true);

commit;
