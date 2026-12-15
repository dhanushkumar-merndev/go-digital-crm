-- Demo data for the Insurance desk, "Go Digital Demo Motors (Test Only)" only.
-- Undo with scripts/sql/unseed-demo-insurance.sql (run it BEFORE unseed-demo-finance.sql if both are used).
--
-- Before changing a case the seed writes one insurance_case_events row (event 'demo_seed') holding
-- the case, its quotes, documents, endorsements, payout and renewals, and its booking's expected
-- delivery date; the unseed restores from that snapshot. Every event the seed adds carries
-- metadata "demo_seed_added". Run it once; a second run stops with "already seeded".
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/seed-demo-insurance.sql
--
-- Insurer names are cleaned up and not put back by the unseed: "Browser QA Insurance" (left by an
-- old browser test) becomes "SBI General Insurance", and "Demo Insurance" becomes "Go Digit General
-- Insurance". Booking delivery dates are moved only for bookings the Finance seed did not move.

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Whitefield Showroom') as wf,
  (select id from public.profiles where email = 'insurance-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'insurance-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'client-admin@demo.go-digital.invalid') as admin
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

do $check$
begin
  if (select count(*) from ctx where org is not null and demo is not null and wf is not null
        and mgr is not null and exe is not null and admin is not null) <> 1 then
    raise exception 'Demo organization, branches or demo users not found';
  end if;
  if exists (select 1 from public.insurance_case_events event_row, ctx
             where event_row.organization_id = ctx.org and event_row.event = 'demo_seed') then
    raise exception 'Insurance demo data is already seeded; run unseed-demo-insurance.sql first';
  end if;
end;
$check$;

-- A quote for a car: IDV from the booking value, OD at about 2.2% of IDV scaled per insurer, the
-- three-year third-party premium by engine class, owner-driver PA, the add-ons asked for, GST 18%.
create function pg_temp.demo_quote(car_value numeric, factor numeric, addon_codes text[], ncb numeric)
returns jsonb
language sql
immutable
as $$
  with base as (
    select round(coalesce(car_value, 1200000) * 0.85 * 0.95, -3) as idv,
      case when coalesce(car_value, 0) > 1500000 then 24305 else 9786 end as tp
  ), priced as (
    select idv, tp, round(idv * 0.022 * factor * (1 - coalesce(ncb, 0) / 100)) as od,
      coalesce((select jsonb_agg(jsonb_build_object('code', code, 'premium',
        round(case code when 'ZERO_DEP' then idv * 0.0035 when 'ENGINE_PROTECT' then idv * 0.0012
                        when 'RETURN_TO_INVOICE' then idv * 0.0022 when 'ROADSIDE_ASSIST' then 300
                        when 'CONSUMABLES' then 900 when 'KEY_REPLACEMENT' then 500
                        when 'TYRE_PROTECT' then 1200 else 400 end * factor)))
                from unnest(addon_codes) code), '[]'::jsonb) as addons
    from base
  )
  select jsonb_build_object('idv', idv, 'od', od, 'tp', tp, 'pa', 1050, 'addons', addons,
    'addon_total', (select coalesce(sum((a ->> 'premium')::numeric), 0) from jsonb_array_elements(addons) a),
    'gst', round((od + tp + 1050 + (select coalesce(sum((a ->> 'premium')::numeric), 0) from jsonb_array_elements(addons) a)) * 0.18),
    'total', od + tp + 1050 + (select coalesce(sum((a ->> 'premium')::numeric), 0) from jsonb_array_elements(addons) a)
             + round((od + tp + 1050 + (select coalesce(sum((a ->> 'premium')::numeric), 0) from jsonb_array_elements(addons) a)) * 0.18))
  from priced;
$$;

-- 1. The Insurance Manager covers two showrooms (Bengaluru Demo + Whitefield), set through the
--    Client Admin's user administration RPC so it is checked and audited like a UI change. The
--    Insurance Executive keeps Bengaluru Demo only.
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

-- 2. Insurers: tidy names, payout % (Insurance Manager only), contacts, add-ons offered.
update public.insurance_insurers insurer_row set name = 'SBI General Insurance', insurer_type = 'PUBLIC_SECTOR',
  version = insurer_row.version + 1, updated_at = now()
from ctx where insurer_row.organization_id = ctx.org and insurer_row.name = 'Browser QA Insurance';
update public.insurance_cases case_row set insurer = 'SBI General Insurance'
from ctx where case_row.organization_id = ctx.org and case_row.insurer = 'Browser QA Insurance';
update public.insurance_quotes quote_row set insurer_name = 'SBI General Insurance'
from ctx where quote_row.organization_id = ctx.org and quote_row.insurer_name = 'Browser QA Insurance';
update public.insurance_insurers insurer_row set name = 'Go Digit General Insurance',
  version = insurer_row.version + 1, updated_at = now()
from ctx where insurer_row.organization_id = ctx.org and insurer_row.name = 'Demo Insurance';
update public.insurance_cases case_row set insurer = 'Go Digit General Insurance'
from ctx where case_row.organization_id = ctx.org and case_row.insurer = 'Demo Insurance';
update public.insurance_quotes quote_row set insurer_name = 'Go Digit General Insurance'
from ctx where quote_row.organization_id = ctx.org and quote_row.insurer_name = 'Demo Insurance';

update public.insurance_insurers insurer_row set
  contact_name = coalesce(insurer_row.contact_name, seed.contact),
  contact_phone = coalesce(insurer_row.contact_phone, seed.phone),
  addons_offered = seed.addons, version = insurer_row.version + 1, updated_at = now()
from ctx, (values
  ('HDFC ERGO', 'Ritu Sharma (dealer desk)', '+91 80 4000 1101', array['ZERO_DEP','ENGINE_PROTECT','RETURN_TO_INVOICE','ROADSIDE_ASSIST','CONSUMABLES','KEY_REPLACEMENT','TYRE_PROTECT','NCB_PROTECT']),
  ('ICICI Lombard', 'Arjun Rao', '+91 80 4000 1102', array['ZERO_DEP','ENGINE_PROTECT','RETURN_TO_INVOICE','ROADSIDE_ASSIST','CONSUMABLES','KEY_REPLACEMENT','NCB_PROTECT']),
  ('Bajaj Allianz', 'Meena Iyer', '+91 80 4000 1103', array['ZERO_DEP','ENGINE_PROTECT','ROADSIDE_ASSIST','CONSUMABLES','KEY_REPLACEMENT','TYRE_PROTECT']),
  ('Tata AIG', 'Karthik N', '+91 80 4000 1104', array['ZERO_DEP','ENGINE_PROTECT','RETURN_TO_INVOICE','ROADSIDE_ASSIST','CONSUMABLES']),
  ('New India Assurance', 'S. Prakash', '+91 80 4000 1105', array['ZERO_DEP','ENGINE_PROTECT','ROADSIDE_ASSIST']),
  ('SBI General Insurance', 'Divya Menon', '+91 80 4000 1106', array['ZERO_DEP','ENGINE_PROTECT','ROADSIDE_ASSIST','CONSUMABLES']),
  ('Go Digit General Insurance', 'Rahul Jain', '+91 80 4000 1107', array['ZERO_DEP','ENGINE_PROTECT','RETURN_TO_INVOICE','ROADSIDE_ASSIST','CONSUMABLES','KEY_REPLACEMENT','TYRE_PROTECT'])
) as seed(name, contact, phone, addons)
where insurer_row.organization_id = ctx.org and insurer_row.name = seed.name and insurer_row.deleted_at is null;

insert into public.insurance_insurer_payouts (insurer_id, organization_id, payout_percent, updated_by, updated_at)
select insurer_row.id, ctx.org, seed.percent, ctx.mgr, now()
from ctx join public.insurance_insurers insurer_row on insurer_row.organization_id = ctx.org
join (values ('HDFC ERGO', 18.5), ('ICICI Lombard', 17.5), ('Bajaj Allianz', 19), ('Tata AIG', 16),
             ('New India Assurance', 15), ('SBI General Insurance', 15), ('Go Digit General Insurance', 20))
  as seed(name, percent) on seed.name = insurer_row.name
on conflict (insurer_id) do update set payout_percent = excluded.payout_percent, updated_by = excluded.updated_by,
  updated_at = excluded.updated_at;

-- 3. Snapshot every case of the demo organization before changing it.
create temp table cs on commit drop as
select case_row.id, case_row.status, case_row.branch_id, case_row.booking_id, case_row.created_at,
  booking_row.status as booking_status, booking_row.total_value, booking_row.expected_delivery_date,
  coalesce(case_row.quoted_premium, 58000) as quoted,
  app_private.insurance_booking_car(case_row.booking_id) ->> 'chassis_number' as chassis,
  app_private.insurance_booking_car(case_row.booking_id) ->> 'engine_number' as engine,
  app_private.insurance_loan_bank(case_row.booking_id) as loan_bank,
  exists (select 1 from public.finance_case_events finance_event
          join public.finance_cases finance_row on finance_row.id = finance_event.finance_case_id
          where finance_row.booking_id = case_row.booking_id and finance_event.event = 'demo_seed'
            and finance_event.metadata ->> 'expected_delivery_date' is distinct from booking_row.expected_delivery_date::text)
    as finance_moved_date,
  (row_number() over (partition by case_row.status order by case_row.created_at, case_row.id))::integer as rn
from public.insurance_cases case_row
join public.bookings booking_row on booking_row.id = case_row.booking_id, ctx
where case_row.organization_id = ctx.org and case_row.deleted_at is null;

insert into public.insurance_case_events (organization_id, insurance_case_id, event, actor_id, note, metadata)
select ctx.org, case_row.id, 'demo_seed', null, '[demo-seed] snapshot',
  jsonb_build_object(
    'case', to_jsonb(case_row),
    'quotes', coalesce((select jsonb_agg(to_jsonb(q)) from public.insurance_quotes q where q.insurance_case_id = case_row.id), '[]'::jsonb),
    'documents', coalesce((select jsonb_agg(to_jsonb(d)) from public.insurance_case_documents d where d.insurance_case_id = case_row.id), '[]'::jsonb),
    'endorsements', coalesce((select jsonb_agg(to_jsonb(e)) from public.insurance_endorsements e where e.insurance_case_id = case_row.id), '[]'::jsonb),
    'payout', (select to_jsonb(p) from public.insurance_case_payouts p where p.insurance_case_id = case_row.id),
    'renewals', coalesce((select jsonb_agg(to_jsonb(r)) from public.insurance_renewals r where r.insurance_case_id = case_row.id), '[]'::jsonb),
    'expected_delivery_date', cs.expected_delivery_date)
from cs join public.insurance_cases case_row on case_row.id = cs.id, ctx;

-- 4. Delivery dates: open cases on bookings due within a week or already past (and that Finance did not
--    already move) get dates over the next weeks; one in fifteen stays a day late and one in fifteen
--    is four days out, so "Delivery date passed" and "Delivery on …" show too. Cars already delivered are insured below.
update public.bookings booking_row set
  expected_delivery_date = case when cs.rn % 15 = 0 then current_date - 1 when cs.rn % 15 = 7 then current_date + 4
                                else current_date + 9 + ((cs.rn * 7) % 45) end,
  updated_at = now()
from cs
where booking_row.id = cs.booking_id and not cs.finance_moved_date
  and cs.status in ('QUOTE_PENDING', 'QUOTE_SHARED', 'CUSTOMER_ACCEPTED')
  and cs.booking_status <> 'DELIVERED'
  and (booking_row.expected_delivery_date is null or booking_row.expected_delivery_date < current_date + 8);

-- A delivered car never left uninsured: those cases are issued (handled with the issued ones).
update cs set status = 'TO_ISSUE' where status = 'QUOTE_PENDING' and booking_status = 'DELIVERED';

-- 5. Issued policies: premium split, IDV, covers, IRDAI papers, proposal, payment, car numbers,
--    loan bank on the policy (four left pending; two of them with an endorsement requested).
create temp table issued on commit drop as
select cs.*, (row_number() over (order by cs.created_at, cs.id))::integer as irn,
  pg_temp.demo_quote(cs.total_value, 0.94 + ((abs(hashtext(cs.id::text)) % 13) / 100.0),
    case when abs(hashtext(cs.id::text)) % 10 < 6 then array['ZERO_DEP', 'ROADSIDE_ASSIST'] else '{}'::text[] end
      || case when abs(hashtext(cs.id::text)) % 3 = 0 then array['ENGINE_PROTECT'] else '{}'::text[] end
      || case when abs(hashtext(cs.id::text)) % 5 = 0 then array['RETURN_TO_INVOICE'] else '{}'::text[] end
      || case when abs(hashtext(cs.id::text)) % 4 = 0 then array['CONSUMABLES'] else '{}'::text[] end,
    0) as q
from cs where cs.status in ('POLICY_ISSUED', 'TO_ISSUE');

update public.insurance_cases case_row set
  status = 'POLICY_ISSUED',
  insurer = coalesce(case_row.insurer, (array['HDFC ERGO', 'ICICI Lombard', 'Bajaj Allianz', 'Tata AIG', 'New India Assurance'])[1 + issued.irn % 5]),
  policy_number = coalesce(case_row.policy_number, 'DEMO-POL-' || lpad(issued.irn::text, 5, '0')),
  policy_start = coalesce(case_row.policy_start, coalesce(issued.expected_delivery_date, current_date) - 2),
  idv = (issued.q ->> 'idv')::numeric, od_premium = (issued.q ->> 'od')::numeric, tp_premium = (issued.q ->> 'tp')::numeric,
  pa_premium = (issued.q ->> 'pa')::numeric, addon_premium = (issued.q ->> 'addon_total')::numeric,
  gst_amount = (issued.q ->> 'gst')::numeric, total_premium = (issued.q ->> 'total')::numeric,
  quoted_premium = coalesce(case_row.quoted_premium, (issued.q ->> 'total')::numeric),
  covers = array['SECTION_TP', 'SECTION_OD', 'SECTION_PA'] || array(select a ->> 'code' from jsonb_array_elements(issued.q -> 'addons') a),
  chassis_number = issued.chassis, engine_number = issued.engine,
  kyc_reference = 'CKYC' || lpad((abs(hashtext(issued.id::text)) % 100000000)::text, 10, '0'),
  premium_paid_amount = (issued.q ->> 'total')::numeric,
  premium_payment_mode = case when issued.loan_bank is not null and issued.irn % 3 = 0 then 'FINANCE_FUNDED' else 'DEALER_COLLECTED' end,
  premium_payment_reference = 'DEMO-PAY-' || issued.irn,
  proposal_number = 'PR-' || lpad(issued.irn::text, 6, '0'),
  hypothecation_on_policy = issued.loan_bank is not null and issued.irn % 40 <> 7,
  hypothecation_bank = case when issued.irn % 40 <> 7 then issued.loan_bank end,
  insurer_id = (select insurer_row.id from public.insurance_insurers insurer_row, ctx
                where insurer_row.organization_id = ctx.org and insurer_row.deleted_at is null
                  and insurer_row.name = coalesce(case_row.insurer, (array['HDFC ERGO', 'ICICI Lombard', 'Bajaj Allianz', 'Tata AIG', 'New India Assurance'])[1 + issued.irn % 5])),
  version = case_row.version + 1, updated_at = now()
from issued where case_row.id = issued.id;

-- Ready-for-delivery and just-delivered cars were insured in the last weeks (so "issued this
-- month" and My Performance show work); older ones keep their old dates.
update public.insurance_cases case_row set
  issued_at = now() - make_interval(days => (issued.irn % 24), hours => (issued.irn % 7)),
  policy_start = (now() - make_interval(days => (issued.irn % 24)))::date
from issued
where case_row.id = issued.id and (issued.booking_status in ('READY_FOR_DELIVERY', 'ALLOCATED') or issued.status = 'TO_ISSUE');
update public.insurance_cases case_row set issued_at = coalesce(case_row.issued_at, case_row.updated_at)
from issued where case_row.id = issued.id;

-- OD and TP ends follow the start date; IRDAI papers and the proposal sit just before issue.
update public.insurance_cases case_row set
  od_end = (case_row.policy_start + interval '1 year')::date - 1,
  tp_end = (case_row.policy_start + interval '3 years')::date - 1,
  policy_end = (case_row.policy_start + interval '1 year')::date - 1,
  option_form_at = case_row.issued_at - interval '2 days', cis_given_at = case_row.issued_at - interval '2 days',
  proposal_submitted_at = case_row.issued_at - interval '1 day',
  premium_paid_at = (case_row.issued_at - interval '1 day')::date,
  last_activity_at = case_row.issued_at
from issued where case_row.id = issued.id;

-- The chosen quote of each issued policy carries the real figures.
update public.insurance_quotes quote_row set idv = case_row.idv, od_premium = case_row.od_premium,
  tp_premium = case_row.tp_premium, pa_premium = case_row.pa_premium, addon_premium = case_row.addon_premium,
  addons = (select q -> 'addons' from issued where issued.id = case_row.id), gst_amount = case_row.gst_amount,
  total_premium = case_row.total_premium, insurer_id = case_row.insurer_id, insurer_name = case_row.insurer,
  version = quote_row.version + 1, updated_at = now()
from public.insurance_cases case_row
where quote_row.id = case_row.chosen_quote_id and case_row.id in (select id from issued);
insert into public.insurance_quotes (organization_id, insurance_case_id, insurer_id, insurer_name, quote_reference, idv,
  od_premium, tp_premium, pa_premium, addon_premium, addons, gst_amount, total_premium, status, shared_at, created_by, created_at)
select ctx.org, case_row.id, case_row.insurer_id, case_row.insurer, 'DEMO-Q-' || issued.irn, case_row.idv,
  case_row.od_premium, case_row.tp_premium, case_row.pa_premium, case_row.addon_premium, issued.q -> 'addons',
  case_row.gst_amount, case_row.total_premium, 'CHOSEN', case_row.option_form_at - interval '1 day', ctx.mgr,
  case_row.option_form_at - interval '2 days'
from issued join public.insurance_cases case_row on case_row.id = issued.id, ctx
where case_row.chosen_quote_id is null;
update public.insurance_cases case_row set chosen_quote_id = quote_row.id
from public.insurance_quotes quote_row
where quote_row.insurance_case_id = case_row.id and quote_row.status = 'CHOSEN' and case_row.chosen_quote_id is null
  and case_row.id in (select id from issued);

-- Policy file stand-in: no real PDF in demo data, so issued cases show the policy number only.
-- Two loan banks still have to go on the policy: an endorsement is requested for them.
insert into public.insurance_endorsements (organization_id, insurance_case_id, endorsement_type, details, requested_by, requested_at)
select ctx.org, issued.id, 'HYPOTHECATION', 'Add ' || issued.loan_bank, ctx.mgr, now() - interval '2 days'
from issued, ctx where issued.loan_bank is not null and issued.irn % 40 = 7 and issued.irn % 80 = 7;

-- Payout: expected on the OD premium at the insurer's rate; policies older than a month are paid.
insert into public.insurance_case_payouts (insurance_case_id, organization_id, payout_percent, payout_expected,
  payout_received, payout_received_at, payout_reference, updated_by)
select case_row.id, ctx.org, payout_row.payout_percent, round(case_row.od_premium * payout_row.payout_percent / 100, 2),
  case when case_row.issued_at < now() - interval '30 days' and issued.irn % 4 <> 0
       then round(case_row.od_premium * payout_row.payout_percent / 100, 2) end,
  case when case_row.issued_at < now() - interval '30 days' and issued.irn % 4 <> 0
       then (case_row.issued_at + interval '25 days')::date end,
  case when case_row.issued_at < now() - interval '30 days' and issued.irn % 4 <> 0 then 'DEMO-PO-' || issued.irn end,
  ctx.mgr
from issued join public.insurance_cases case_row on case_row.id = issued.id
join public.insurance_insurer_payouts payout_row on payout_row.insurer_id = case_row.insurer_id, ctx
on conflict (insurance_case_id) do nothing;

-- 6. Renewals: fourteen policies come up for own-damage renewal in the next eight weeks and three
--    are a few days late; a mix of contacted, quoted, renewed and lost.
create temp table renewing on commit drop as
select issued.id, (row_number() over (order by issued.irn))::integer as k
from issued where issued.booking_status = 'DELIVERED' and issued.branch_id in (select demo from ctx union select wf from ctx)
limit 17;
update public.insurance_cases case_row set
  policy_start = case when renewing.k <= 14 then current_date - 365 + renewing.k * 4 else current_date - 365 - (renewing.k - 14) * 5 end,
  issued_at = (case when renewing.k <= 14 then current_date - 365 + renewing.k * 4 else current_date - 365 - (renewing.k - 14) * 5 end) - interval '1 day'
from renewing where case_row.id = renewing.id;
update public.insurance_cases case_row set
  od_end = (case_row.policy_start + interval '1 year')::date - 1,
  policy_end = (case_row.policy_start + interval '1 year')::date - 1,
  tp_end = (case_row.policy_start + interval '3 years')::date - 1
from renewing where case_row.id = renewing.id;
-- Every other renewal is the Executive's (Bengaluru Demo only), so both roles have renewals to work.
update public.insurance_cases case_row set assigned_user_id = ctx.exe
from renewing, ctx where case_row.id = renewing.id and renewing.k % 2 = 0 and case_row.branch_id = ctx.demo;
insert into public.insurance_renewals (organization_id, insurance_case_id, due_date, status, contacted_at,
  quoted_insurer, quoted_premium, renewed_insurer, renewed_policy_number, renewed_premium, renewed_od_end, renewed_at,
  lost_reason, next_followup_at, followup_note, actor_id)
select ctx.org, case_row.id, case_row.od_end,
  case when renewing.k % 5 = 0 then 'RENEWED' when renewing.k = 7 then 'LOST' when renewing.k % 4 = 0 then 'QUOTED'
       when renewing.k % 3 = 0 then 'CONTACTED' else 'DUE' end,
  case when renewing.k % 3 = 0 or renewing.k % 4 = 0 or renewing.k % 5 = 0 or renewing.k = 7 then now() - interval '3 days' end,
  case when renewing.k % 4 = 0 or renewing.k % 5 = 0 then case_row.insurer end,
  case when renewing.k % 4 = 0 or renewing.k % 5 = 0 then round(coalesce(case_row.od_premium, 25000) * 0.8 * 1.18) end,
  case when renewing.k % 5 = 0 then case_row.insurer end,
  case when renewing.k % 5 = 0 then 'DEMO-REN-' || renewing.k end,
  case when renewing.k % 5 = 0 then round(coalesce(case_row.od_premium, 25000) * 0.8 * 1.18) end,
  case when renewing.k % 5 = 0 then (case_row.od_end + interval '1 year')::date end,
  case when renewing.k % 5 = 0 then now() - interval '1 day' end,
  case when renewing.k = 7 then 'Renewed elsewhere: cheaper online quote' end,
  case when renewing.k % 3 = 0 and renewing.k % 5 <> 0 then now() + interval '2 days' end,
  case when renewing.k % 3 = 0 and renewing.k % 5 <> 0 then 'Customer comparing with an online quote' end,
  case when renewing.k % 2 = 0 then ctx.exe else ctx.mgr end
from renewing join public.insurance_cases case_row on case_row.id = renewing.id, ctx
on conflict (insurance_case_id, due_date) do nothing;

-- 7. Open cases. Quotes for a case come from two or three insurers.
create temp table open_cases on commit drop as
select cs.*, (row_number() over (order by cs.created_at, cs.id))::integer as orn
from cs where cs.status in ('QUOTE_PENDING', 'QUOTE_SHARED', 'CUSTOMER_ACCEPTED');

-- Stage each open case lands in:
--   ACCEPTED_OLD  existing Customer accepted cases
--   PROPOSAL      allocated cars with the paperwork done (proposal sent, policy awaited)
--   OWN_DONE      the customer's own policy, checked
--   OWN_OPEN      the customer brings their own policy, papers still coming
--   SHARED        quotes shared, waiting on the customer
--   QUOTED        one quote in, not shared yet
--   PENDING       nothing yet
alter table open_cases add column stage text;
update open_cases set stage = case
  when status = 'CUSTOMER_ACCEPTED' then 'ACCEPTED_OLD'
  when chassis is not null and status = 'QUOTE_PENDING' and orn % 2 = 0 then 'PROPOSAL'
  when chassis is not null and status = 'QUOTE_SHARED' and rn <= 3 then 'OWN_DONE'
  when status = 'QUOTE_SHARED' then 'SHARED'
  when orn % 41 = 5 then 'OWN_OPEN'
  when orn % 7 in (1, 2) then 'SHARED'
  when orn % 7 = 3 then 'QUOTED'
  else 'PENDING' end;

insert into public.insurance_quotes (organization_id, insurance_case_id, insurer_id, insurer_name, quote_reference, idv,
  od_premium, tp_premium, pa_premium, addon_premium, addons, ncb_percent, gst_amount, total_premium, valid_until,
  status, shared_at, created_by, created_at)
select ctx.org, open_cases.id, insurer_row.id, insurer_row.name, 'DEMO-Q-' || open_cases.orn || '-' || pick.n,
  (q ->> 'idv')::numeric, (q ->> 'od')::numeric, (q ->> 'tp')::numeric, (q ->> 'pa')::numeric,
  (q ->> 'addon_total')::numeric, q -> 'addons', case when open_cases.orn % 6 = 0 then 25 else 0 end,
  (q ->> 'gst')::numeric, (q ->> 'total')::numeric,
  case when open_cases.stage = 'SHARED' and open_cases.orn % 9 = 0 then current_date - 2 else current_date + 10 end,
  'ACTIVE',
  case when open_cases.stage in ('SHARED', 'PROPOSAL', 'ACCEPTED_OLD') then now() - make_interval(days => 1 + open_cases.orn % 6) end,
  case when open_cases.orn % 2 = 0 then ctx.exe else ctx.mgr end,
  now() - make_interval(days => 2 + open_cases.orn % 8)
from open_cases, ctx,
  lateral generate_series(1, case open_cases.stage when 'QUOTED' then 1 when 'PENDING' then 0
                                                   when 'OWN_DONE' then 0 when 'OWN_OPEN' then 0
                                                   else 2 + open_cases.orn % 2 end) as pick(n)
  join lateral (select insurer_row.* from public.insurance_insurers insurer_row
                where insurer_row.organization_id = ctx.org and insurer_row.deleted_at is null
                  and insurer_row.name = (array['HDFC ERGO', 'ICICI Lombard', 'Bajaj Allianz', 'Tata AIG', 'Go Digit General Insurance'])
                    [1 + (open_cases.orn + pick.n) % 5]) insurer_row on true,
  lateral (select pg_temp.demo_quote(open_cases.total_value, 0.9 + pick.n * 0.05 + (open_cases.orn % 4) / 100.0,
             case when pick.n = 1 then array['ZERO_DEP', 'ROADSIDE_ASSIST'] when pick.n = 2 then array['ZERO_DEP', 'ENGINE_PROTECT', 'ROADSIDE_ASSIST']
                  else array['ZERO_DEP', 'RETURN_TO_INVOICE', 'ENGINE_PROTECT', 'CONSUMABLES', 'ROADSIDE_ASSIST'] end,
             case when open_cases.orn % 6 = 0 then 25 else 0 end) as q) priced;

-- Customer accepted and proposal cases: the cheapest quote is chosen and its figures copied.
update public.insurance_quotes quote_row set status = 'CHOSEN', version = quote_row.version + 1
from (select distinct on (quote_row.insurance_case_id) quote_row.id
      from public.insurance_quotes quote_row join open_cases on open_cases.id = quote_row.insurance_case_id
      where open_cases.stage in ('ACCEPTED_OLD', 'PROPOSAL') and quote_row.quote_reference like 'DEMO-Q-%'
      order by quote_row.insurance_case_id, quote_row.total_premium) cheapest
where quote_row.id = cheapest.id;

update public.insurance_cases case_row set
  status = case open_cases.stage when 'ACCEPTED_OLD' then 'CUSTOMER_ACCEPTED' when 'PROPOSAL' then 'PROPOSAL_SUBMITTED'
                                 when 'SHARED' then 'QUOTE_SHARED' when 'OWN_DONE' then 'OWN_POLICY'
                                 else 'QUOTE_PENDING' end,
  own_policy = open_cases.stage in ('OWN_DONE', 'OWN_OPEN'),
  chosen_quote_id = chosen.id, insurer_id = coalesce(chosen.insurer_id, case_row.insurer_id),
  insurer = case when open_cases.stage in ('OWN_DONE', 'OWN_OPEN') then 'Acko General Insurance'
                 else coalesce(chosen.insurer_name, case_row.insurer) end,
  idv = chosen.idv, od_premium = chosen.od_premium, tp_premium = chosen.tp_premium, pa_premium = chosen.pa_premium,
  addon_premium = chosen.addon_premium, gst_amount = chosen.gst_amount, total_premium = chosen.total_premium,
  covers = case when chosen.id is not null
                then array['SECTION_TP', 'SECTION_OD', 'SECTION_PA'] || array(select a ->> 'code' from jsonb_array_elements(chosen.addons) a)
                when open_cases.stage = 'OWN_DONE' then array['SECTION_TP', 'SECTION_OD', 'SECTION_PA', 'ZERO_DEP']
                else case_row.covers end,
  option_form_at = case when open_cases.stage = 'PROPOSAL' or (open_cases.stage = 'ACCEPTED_OLD' and open_cases.orn % 2 = 0)
                        then now() - interval '2 days' end,
  cis_given_at = case when open_cases.stage = 'PROPOSAL' or (open_cases.stage = 'ACCEPTED_OLD' and open_cases.orn % 2 = 0)
                      then now() - interval '2 days' end,
  kyc_reference = case when open_cases.stage not in ('PENDING', 'QUOTED') then 'CKYC' || lpad((abs(hashtext(open_cases.id::text)) % 100000000)::text, 10, '0') end,
  ncb_source = case when open_cases.orn % 6 = 0 then 'EXCHANGE' else 'NONE' end,
  ncb_percent = case when open_cases.orn % 6 = 0 then 25 end,
  previous_insurer = case when open_cases.orn % 6 = 0 then 'Bajaj Allianz' end,
  previous_policy_number = case when open_cases.orn % 6 = 0 then 'OLD-' || open_cases.orn end,
  chassis_number = case when open_cases.stage in ('PROPOSAL', 'OWN_DONE') then open_cases.chassis end,
  engine_number = case when open_cases.stage in ('PROPOSAL', 'OWN_DONE') then open_cases.engine end,
  proposal_number = case when open_cases.stage = 'PROPOSAL' then 'PR-O-' || lpad(open_cases.orn::text, 5, '0') end,
  proposal_submitted_at = case when open_cases.stage = 'PROPOSAL' then now() - interval '1 day' end,
  premium_paid_amount = case when open_cases.stage = 'PROPOSAL' then chosen.total_premium end,
  premium_payment_mode = case when open_cases.stage = 'PROPOSAL' then 'DEALER_COLLECTED' end,
  premium_payment_reference = case when open_cases.stage = 'PROPOSAL' then 'DEMO-PAY-O-' || open_cases.orn end,
  premium_paid_at = case when open_cases.stage = 'PROPOSAL' then current_date - 1 end,
  policy_number = case when open_cases.stage = 'OWN_DONE' then 'ACKO-' || lpad(open_cases.orn::text, 8, '0') end,
  policy_start = case when open_cases.stage = 'OWN_DONE' then current_date - 3 end,
  od_end = case when open_cases.stage = 'OWN_DONE' then current_date + 361 end,
  tp_end = case when open_cases.stage = 'OWN_DONE' then current_date + 1091 end,
  policy_end = case when open_cases.stage = 'OWN_DONE' then current_date + 361 end,
  hypothecation_on_policy = open_cases.stage = 'OWN_DONE' and open_cases.loan_bank is not null,
  hypothecation_bank = case when open_cases.stage = 'OWN_DONE' then open_cases.loan_bank end,
  issued_at = case when open_cases.stage = 'OWN_DONE' then now() - interval '3 days' end,
  due_at = case when open_cases.stage = 'OWN_DONE' then null
                else coalesce((select booking_row.expected_delivery_date from public.bookings booking_row where booking_row.id = open_cases.booking_id) - 3,
                              current_date + 5)::timestamptz end,
  next_followup_at = case when open_cases.stage = 'SHARED' and open_cases.orn % 5 = 0 then now() - interval '4 hours'
                          when open_cases.stage = 'SHARED' and open_cases.orn % 5 = 1 then now() + interval '1 day' end,
  followup_note = case when open_cases.stage = 'SHARED' and open_cases.orn % 5 in (0, 1) then 'Customer comparing zero-dep cover' end,
  last_activity_at = case when open_cases.orn % 5 = 4 and open_cases.stage = 'SHARED' then now() - interval '5 days'
                          else now() - make_interval(hours => 2 + open_cases.orn % 40) end,
  version = case_row.version + 1, updated_at = now()
from open_cases
left join lateral (select quote_row.* from public.insurance_quotes quote_row
                   where quote_row.insurance_case_id = open_cases.id and quote_row.status = 'CHOSEN' limit 1) chosen on true
where case_row.id = open_cases.id;

-- Withdraw the other quotes of a proposal case (the insurer chosen is the one the proposal went to).
-- They stay listed as quotes the customer did not take, so the comparison is still there.

-- Who works what: the Executive gets half of the open Bengaluru Demo cases, eight fresh ones stay
-- unassigned for "Not taken yet", the Manager keeps the rest of Bengaluru Demo and Whitefield.
update public.insurance_cases case_row set
  assigned_user_id = case when open_cases.stage = 'PENDING' and open_cases.orn % 37 = 0 then null
                          when open_cases.branch_id = ctx.demo and open_cases.orn % 2 = 0 then ctx.exe
                          when open_cases.branch_id in (ctx.demo, ctx.wf) then ctx.mgr
                          else case_row.assigned_user_id end,
  claimed_at = case when open_cases.branch_id in (ctx.demo, ctx.wf) then now() - make_interval(days => 1 + open_cases.orn % 9) end
from open_cases, ctx where case_row.id = open_cases.id;
update public.insurance_cases case_row set assigned_user_id = null, claimed_at = null
from (select open_cases.id from open_cases, ctx where open_cases.branch_id = ctx.demo and open_cases.stage = 'PENDING'
      order by open_cases.created_at desc limit 8) fresh
where case_row.id = fresh.id;

-- 8. Documents: checklists follow buyer type, NCB and own policy; then a realistic mix.
do $docs$
declare
  target uuid;
begin
  for target in select id from open_cases loop
    perform app_private.sync_insurance_case_checklist(target);
  end loop;
end;
$docs$;

update public.insurance_case_documents document_row set
  status = case
    when open_cases.stage in ('PROPOSAL', 'OWN_DONE') then 'VERIFIED'
    when open_cases.stage = 'ACCEPTED_OLD' and open_cases.orn % 3 = 1 and document_row.sort_order = 30 then 'REJECTED'
    when open_cases.stage = 'ACCEPTED_OLD' then case when document_row.sort_order <= 40 then 'VERIFIED' else 'MISSING' end
    when open_cases.stage = 'SHARED' and open_cases.orn % 13 = 2 and document_row.sort_order = 30 then 'REJECTED'
    when open_cases.stage = 'SHARED' and document_row.sort_order <= 20 then 'VERIFIED'
    when open_cases.stage = 'OWN_OPEN' and document_row.sort_order = 10 then 'VERIFIED'
    else 'MISSING' end,
  seen_offline = open_cases.stage in ('PROPOSAL', 'OWN_DONE', 'ACCEPTED_OLD', 'SHARED', 'OWN_OPEN'),
  reject_reason = case when (open_cases.stage = 'ACCEPTED_OLD' and open_cases.orn % 3 = 1 and document_row.sort_order = 30)
                         or (open_cases.stage = 'SHARED' and open_cases.orn % 13 = 2 and document_row.sort_order = 30)
                       then 'Address does not match the sale invoice' end,
  verified_by = case when open_cases.orn % 2 = 0 then (select exe from ctx) else (select mgr from ctx) end,
  verified_at = now() - interval '1 day', version = document_row.version + 1, updated_at = now()
from open_cases
where document_row.insurance_case_id = open_cases.id and document_row.superseded_at is null
  and open_cases.stage not in ('PENDING', 'QUOTED');
update public.insurance_case_documents document_row set seen_offline = false, verified_by = null, verified_at = null
from open_cases where document_row.insurance_case_id = open_cases.id and document_row.status = 'MISSING';
update public.insurance_cases case_row set documents_requested_at = now() - interval '2 days'
from open_cases where case_row.id = open_cases.id and open_cases.stage in ('SHARED', 'ACCEPTED_OLD', 'OWN_OPEN');

-- 9. Timeline, so the case history, My Performance and the team table show real work. Each event
--    is marked demo_seed_added for the unseed.
insert into public.insurance_case_events (organization_id, insurance_case_id, event, from_status, to_status, actor_id,
  note, metadata, created_at)
select ctx.org, case_row.id, steps.event, steps.from_status, steps.to_status,
  coalesce(case_row.assigned_user_id, ctx.mgr), steps.note, jsonb_build_object('demo_seed_added', true), steps.at
from open_cases join public.insurance_cases case_row on case_row.id = open_cases.id, ctx,
  lateral (values
    ('taken', null::text, null::text, null::text, case_row.claimed_at, case_row.claimed_at is not null and case_row.assigned_user_id is not null),
    ('quote_added', null, null, null, now() - make_interval(days => 2 + open_cases.orn % 8), open_cases.stage not in ('PENDING', 'OWN_DONE', 'OWN_OPEN')),
    ('customer_quotes_sent', 'QUOTE_PENDING', 'QUOTE_SHARED', 'Whatsapp (sent by hand)', now() - make_interval(days => 1 + open_cases.orn % 6),
      open_cases.stage in ('SHARED', 'PROPOSAL', 'ACCEPTED_OLD')),
    ('quote_chosen', 'QUOTE_SHARED', 'CUSTOMER_ACCEPTED', null, now() - interval '3 days', open_cases.stage in ('PROPOSAL', 'ACCEPTED_OLD')),
    ('proposal_submitted', 'CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED', case_row.proposal_number, now() - interval '1 day', open_cases.stage = 'PROPOSAL'),
    ('own_policy_started', 'QUOTE_PENDING', 'QUOTE_PENDING', null, now() - interval '4 days', open_cases.stage in ('OWN_DONE', 'OWN_OPEN')),
    ('own_policy_verified', 'QUOTE_PENDING', 'OWN_POLICY', case_row.policy_number, now() - interval '3 days', open_cases.stage = 'OWN_DONE')
  ) as steps(event, from_status, to_status, note, at, wanted)
where steps.wanted and steps.at is not null;

insert into public.insurance_case_events (organization_id, insurance_case_id, event, from_status, to_status, actor_id,
  note, metadata, created_at)
select ctx.org, case_row.id, 'policy_issued', 'PROPOSAL_SUBMITTED', 'POLICY_ISSUED',
  case when case_row.branch_id = ctx.demo and issued.irn % 2 = 0 then ctx.exe else ctx.mgr end,
  case_row.policy_number, jsonb_build_object('demo_seed_added', true), case_row.issued_at
from issued join public.insurance_cases case_row on case_row.id = issued.id, ctx
where case_row.issued_at >= now() - interval '60 days';

insert into public.insurance_case_events (organization_id, insurance_case_id, event, actor_id, note, metadata, created_at)
select ctx.org, renewal_row.insurance_case_id,
  case renewal_row.status when 'RENEWED' then 'renewal_renewed' when 'LOST' then 'renewal_lost'
                          when 'QUOTED' then 'renewal_quote' else 'renewal_contact' end,
  renewal_row.actor_id, coalesce(renewal_row.renewed_policy_number, renewal_row.lost_reason, renewal_row.quoted_insurer),
  jsonb_build_object('demo_seed_added', true, 'renewal_id', renewal_row.id),
  coalesce(renewal_row.renewed_at, renewal_row.contacted_at)
from public.insurance_renewals renewal_row join renewing on renewing.id = renewal_row.insurance_case_id, ctx
where renewal_row.status <> 'DUE';

select
  (select count(*) from cs) as cases,
  (select count(*) from issued) as issued,
  (select count(*) from open_cases) as open_cases,
  (select string_agg(stage || ' ' || n, ', ' order by stage) from (select stage, count(*) n from open_cases group by stage) s) as stages,
  (select count(*) from renewing) as renewals;

commit;
