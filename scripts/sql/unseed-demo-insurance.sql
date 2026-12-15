-- Removes what scripts/sql/seed-demo-insurance.sql changed in "Go Digital Demo Motors (Test Only)",
-- restoring each case and everything under it from the 'demo_seed' snapshot event the seed wrote
-- before touching it. Run it before unseed-demo-finance.sql when both are used. Insurer name
-- clean-ups ("SBI General Insurance", "Go Digit General Insurance") and contacts stay.
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/unseed-demo-insurance.sql

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.profiles where email = 'insurance-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'client-admin@demo.go-digital.invalid') as admin
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

create temp table snapshots on commit drop as
select event_row.insurance_case_id as case_id, event_row.metadata
from public.insurance_case_events event_row, ctx
where event_row.organization_id = ctx.org and event_row.event = 'demo_seed';

-- Quotes are referenced by the case: unhook first, then put the saved quotes back.
update public.insurance_cases case_row set chosen_quote_id = null
from snapshots where case_row.id = snapshots.case_id;
delete from public.insurance_quotes quote_row using snapshots where quote_row.insurance_case_id = snapshots.case_id;
insert into public.insurance_quotes
select saved.* from snapshots, jsonb_populate_recordset(null::public.insurance_quotes, snapshots.metadata -> 'quotes') saved;

-- Every column of the case back to what it was.
do $restore$
declare
  columns text;
begin
  select string_agg(format('%I = saved.%I', column_name, column_name), ', ' order by ordinal_position)
  into columns
  from information_schema.columns
  where table_schema = 'public' and table_name = 'insurance_cases' and column_name <> 'id';
  execute format('update public.insurance_cases case_row set %s
    from snapshots, jsonb_populate_record(null::public.insurance_cases, snapshots.metadata -> ''case'') saved
    where case_row.id = snapshots.case_id', columns);
end;
$restore$;

-- Documents, endorsements, payout and renewals exactly as saved.
delete from public.insurance_case_documents document_row using snapshots where document_row.insurance_case_id = snapshots.case_id;
insert into public.insurance_case_documents
select saved.* from snapshots, jsonb_populate_recordset(null::public.insurance_case_documents, snapshots.metadata -> 'documents') saved;
delete from public.insurance_endorsements endorsement_row using snapshots where endorsement_row.insurance_case_id = snapshots.case_id;
insert into public.insurance_endorsements
select saved.* from snapshots, jsonb_populate_recordset(null::public.insurance_endorsements, snapshots.metadata -> 'endorsements') saved;
delete from public.insurance_case_payouts payout_row using snapshots where payout_row.insurance_case_id = snapshots.case_id;
insert into public.insurance_case_payouts
select saved.* from snapshots, jsonb_populate_record(null::public.insurance_case_payouts, snapshots.metadata -> 'payout') saved
where snapshots.metadata -> 'payout' is not null and snapshots.metadata -> 'payout' <> 'null'::jsonb;
delete from public.insurance_renewals renewal_row using snapshots where renewal_row.insurance_case_id = snapshots.case_id;
insert into public.insurance_renewals
select saved.* from snapshots, jsonb_populate_recordset(null::public.insurance_renewals, snapshots.metadata -> 'renewals') saved;

-- Booking delivery dates.
update public.bookings booking_row set expected_delivery_date = (snapshots.metadata ->> 'expected_delivery_date')::date,
  updated_at = now()
from snapshots join public.insurance_cases case_row on case_row.id = snapshots.case_id
where booking_row.id = case_row.booking_id
  and booking_row.expected_delivery_date is distinct from (snapshots.metadata ->> 'expected_delivery_date')::date;

-- Seed timeline rows and snapshots.
delete from public.insurance_case_events event_row using ctx
where event_row.organization_id = ctx.org and (event_row.event = 'demo_seed' or event_row.metadata ? 'demo_seed_added');

-- Insurer payout % and add-ons offered.
update public.insurance_insurer_payouts payout_row set payout_percent = 0, updated_at = now()
from ctx where payout_row.organization_id = ctx.org;
update public.insurance_insurers insurer_row set addons_offered = '{}', updated_at = now()
from ctx where insurer_row.organization_id = ctx.org;

-- Insurance Manager back to one showroom.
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
