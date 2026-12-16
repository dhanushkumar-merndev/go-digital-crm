-- Demo data for the RTO desk, "Go Digital Demo Motors (Test Only)" only.
-- Undo with scripts/sql/unseed-demo-rto.sql.
--
-- Before changing anything the seed writes one rto_case_events row (event 'demo_seed') per case of
-- the organization, holding the case row and its checklist; the unseed restores from that
-- snapshot. Offices it adds carry notes 'demo_seed', payments a reference starting 'DEMO-', and
-- events it adds metadata "demo_seed_added". Run it once; a second run stops with "already seeded".
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/seed-demo-rto.sql
--
-- What it gives the desk: an RTO office per branch (KA-01, KA-53, KA-09, KA-25), real-looking
-- unique registration numbers on every completed case (with plate and RC handed over), and open
-- cases spread over every stage: papers half in, ready to apply, on Vahan (some waiting too long),
-- queries, temporary registrations (two expiring this week), registered with plates and RC cards
-- at each step.

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.profiles where email = 'rto-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'rto-executive@demo.go-digital.invalid') as exe
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

do $check$
begin
  if (select count(*) from ctx where org is not null and mgr is not null and exe is not null) <> 1 then
    raise exception 'Demo organization or RTO demo users not found';
  end if;
  if exists (select 1 from public.rto_case_events event_row, ctx
             where event_row.organization_id = ctx.org and event_row.event = 'demo_seed') then
    raise exception 'RTO demo data is already seeded; run unseed-demo-rto.sql first';
  end if;
end;
$check$;

-- Snapshot every case and its checklist.
insert into public.rto_case_events (organization_id, rto_case_id, event, metadata)
select case_row.organization_id, case_row.id, 'demo_seed',
  jsonb_build_object('case', to_jsonb(case_row),
    'documents', coalesce((select jsonb_agg(to_jsonb(document_row)) from public.rto_case_documents document_row
                           where document_row.rto_case_id = case_row.id), '[]'::jsonb))
from public.rto_cases case_row, ctx
where case_row.organization_id = ctx.org;

-- Offices, one per branch, by the branch's town.
insert into public.rto_offices (organization_id, state_code, code, name, address, contact_phone, branch_ids, notes, created_by)
select ctx.org, 'KA', office.code, office.name, office.address, office.phone,
  array(select branch_row.id from public.branches branch_row
        where branch_row.organization_id = ctx.org and branch_row.deleted_at is null
          and branch_row.name = office.branch_name),
  'demo_seed', ctx.mgr
from ctx, (values
  ('KA-01', 'Bengaluru Central (Koramangala)', 'Koramangala 3rd Block, Bengaluru 560034', '080-25533525', 'Bengaluru Demo Showroom'),
  ('KA-53', 'Bengaluru East (K.R. Puram)', 'Old Madras Road, K.R. Puram, Bengaluru 560036', '080-25610344', 'Bengaluru Whitefield Showroom'),
  ('KA-09', 'Mysuru West', 'Bannimantap, Mysuru 570015', '0821-2490077', 'Mysuru Showroom'),
  ('KA-25', 'Dharwad (Hubballi)', 'Gokul Road, Hubballi 580030', '0836-2332177', 'Hubballi Showroom (opening soon)')
) as office(code, name, address, phone, branch_name);

update public.rto_cases case_row
set rto_office_id = office_row.id
from public.rto_offices office_row, ctx
where case_row.organization_id = ctx.org and office_row.organization_id = ctx.org
  and office_row.notes = 'demo_seed' and case_row.branch_id = any(office_row.branch_ids);

-- Road tax at the Karnataka bands, plus the fixed fees.
create function pg_temp.road_tax(invoice numeric, fuel text)
returns numeric
language sql
immutable
as $$
  select case when fuel = 'ELECTRIC' then 0
              else round(coalesce(invoice, 900000) *
                     case when coalesce(invoice, 900000) <= 500000 then 0.13
                          when coalesce(invoice, 900000) <= 1000000 then 0.14
                          when coalesce(invoice, 900000) <= 2000000 then 0.17
                          else 0.18 end) end
$$;

create function pg_temp.pay(target_case uuid, paid date, who uuid)
returns void
language sql
as $$
  insert into public.rto_case_payments (organization_id, rto_case_id, fee_code, name, amount, paid_on, payment_mode, reference, created_by)
  select case_row.organization_id, case_row.id, fee.code, fee.name, fee.amount, paid, 'ONLINE',
    'DEMO-' || upper(substr(md5(case_row.id::text), 1, 10)), who
  from public.rto_cases case_row,
    lateral (values ('ROAD_TAX', 'Road tax', pg_temp.road_tax(case_row.invoice_value, case_row.fuel)),
                    ('REGISTRATION', 'Registration fee', 600::numeric),
                    ('SMART_CARD', 'Smart card (RC)', 200::numeric),
                    ('HSRP', 'Number plate (HSRP)', 1100::numeric)) as fee(code, name, amount)
  where case_row.id = target_case;
  update public.rto_cases set paid_amount = (select coalesce(sum(amount), 0) from public.rto_case_payments
                                              where rto_case_id = target_case and voided_at is null),
    tax_paid_at = paid::timestamptz + interval '11 hours'
  where id = target_case;
$$;

-- Every completed case: a real-looking unique number, its application, plate and RC handed over.
with ranked as (
  select case_row.id, office_row.code,
    row_number() over (order by case_row.created_at, case_row.id) as rn,
    coalesce(case_row.completed_at, case_row.submitted_at, case_row.updated_at) as done_at
  from public.rto_cases case_row
  join ctx on case_row.organization_id = ctx.org
  left join public.rto_offices office_row on office_row.id = case_row.rto_office_id
  where case_row.status = 'COMPLETED'
)
update public.rto_cases case_row set
  registration_number = replace(coalesce(ranked.code, 'KA-01'), '-', '') || 'M' || chr(65 + (ranked.rn::int / 9000) % 26)
    || chr(65 + (ranked.rn::int * 7) % 26) || lpad(((ranked.rn * 7919) % 9000 + 1000)::text, 4, '0'),
  application_number = replace(coalesce(ranked.code, 'KA-01'), '-', '') || to_char(ranked.done_at - interval '3 days', 'YYMMDD')
    || lpad(((ranked.rn * 131) % 100000)::text, 5, '0'),
  submitted_at = coalesce(case_row.submitted_at, ranked.done_at - interval '3 days'),
  registered_at = ranked.done_at - interval '1 day',
  plate_vendor = 'Rosmerta Safety Systems',
  plate_ordered_at = ranked.done_at - interval '20 hours',
  plate_received_at = ranked.done_at - interval '10 hours',
  plate_fitted_at = ranked.done_at - interval '6 hours',
  plate_fitment_uploaded_at = ranked.done_at - interval '4 hours',
  rc_dispatched_at = ranked.done_at - interval '3 hours',
  rc_received_at = ranked.done_at - interval '2 hours',
  rc_handed_at = ranked.done_at,
  rc_handed_to = 'Customer',
  completed_at = ranked.done_at
from ranked
where case_row.id = ranked.id;

select pg_temp.pay(case_row.id, (case_row.submitted_at - interval '1 day')::date, coalesce(case_row.assigned_user_id, ctx.mgr))
from public.rto_cases case_row, ctx
where case_row.organization_id = ctx.org and case_row.status = 'COMPLETED';

-- Open cases: spread the allocated ones over every stage, insured ones first.
create temp table pool on commit drop as
select case_row.id, row_number() over (
  order by app_private.booking_insured(case_row.booking_id) desc, (case_row.status = 'SUBMITTED') desc,
           case_row.created_at desc, case_row.id) as rn
from public.rto_cases case_row, ctx
where case_row.organization_id = ctx.org and case_row.status in ('DOCUMENTS', 'SUBMITTED')
  and case_row.chassis_number is not null;

-- Who works it.
update public.rto_cases case_row
set assigned_user_id = case when pool.rn % 3 = 0 then ctx.mgr else ctx.exe end,
    claimed_at = coalesce(case_row.claimed_at, now() - (pool.rn || ' hours')::interval)
from pool, ctx
where case_row.id = pool.id and pool.rn <= 56 and case_row.assigned_user_id is null;

-- Papers: all in for everything from "ready" on, half in for the next twelve.
update public.rto_case_documents document_row
set status = 'VERIFIED', seen_offline = true, verified_by = ctx.mgr,
    verified_at = now() - interval '2 days', version = document_row.version + 1, updated_at = now()
from pool, ctx
where document_row.rto_case_id = pool.id and pool.rn <= 44 and document_row.required
  and document_row.status <> 'VERIFIED' and document_row.superseded_at is null;

update public.rto_case_documents document_row
set status = 'VERIFIED', seen_offline = true, verified_by = ctx.exe,
    verified_at = now() - interval '1 day', version = document_row.version + 1, updated_at = now()
from pool, ctx
where document_row.rto_case_id = pool.id and pool.rn between 45 and 56 and document_row.required
  and document_row.status <> 'VERIFIED' and document_row.superseded_at is null
  and document_row.sort_order % 2 = 0;

-- Tax paid for everything from "ready" on.
select pg_temp.pay(pool.id, (now() - (((pool.rn % 9) + 2) || ' days')::interval)::date, ctx.exe)
from pool, ctx
where pool.rn <= 44;

-- Applied on Vahan: rn 1-26 (the insured, allocated cars come first in the pool). Days on Vahan grow with rn so some wait too long.
update public.rto_cases case_row set
  status = 'SUBMITTED',
  submitted_at = now() - (((pool.rn % 10) + 1) || ' days')::interval,
  application_number = replace(coalesce(office_row.code, 'KA-01'), '-', '')
    || to_char(now() - (((pool.rn % 10) + 1) || ' days')::interval, 'YYMMDD') || lpad((40000 + pool.rn * 17)::text, 5, '0')
from pool, ctx, public.rto_cases base
left join public.rto_offices office_row on office_row.id = base.rto_office_id
where case_row.id = pool.id and base.id = pool.id and pool.rn <= 26;

-- Ready to apply: rn 27-30 have every paper and the tax paid, not yet on Vahan; rn 31-44 the same
-- but wait for the Insurance desk's policy.
update public.rto_cases case_row set status = 'DOCUMENTS', submitted_at = null, application_number = null
from pool
where case_row.id = pool.id and pool.rn between 27 and 44;

-- Older cases already on Vahan without the car allocated still get an application number.
update public.rto_cases case_row set
  application_number = 'KA01' || to_char(coalesce(case_row.submitted_at, now()), 'YYMMDD')
    || lpad((60000 + (abs(hashtext(case_row.id::text)) % 39999))::text, 5, '0'),
  submitted_at = coalesce(case_row.submitted_at, now() - interval '4 days')
from ctx
where case_row.organization_id = ctx.org and case_row.status = 'SUBMITTED' and case_row.application_number is null;

-- Queries: rn 13-18.
update public.rto_cases case_row set
  status = 'QUERY_RAISED', query_count = 1, query_raised_at = now() - interval '1 day',
  query_reason = (array['Form 21 dealer stamp not clear; upload a fresh scan',
                        'Address proof name does not match the invoice',
                        'Form 20 not signed by the financier',
                        'Photo of the buyer missing on Form 20',
                        'Insurance policy chassis number does not match',
                        'PAN copy unreadable'])[(pool.rn - 12)::int]
from pool
where case_row.id = pool.id and pool.rn between 13 and 18;

-- Temporary registrations: rn 9-12, two ending this week.
update public.rto_cases case_row set
  status = 'TEMPORARY',
  tr_number = 'KA01TR' || to_char(now(), 'YYYY') || lpad((pool.rn * 389)::text, 6, '0'),
  tr_issued_at = now() - interval '25 days',
  tr_valid_until = (now() + ((case when pool.rn <= 10 then pool.rn - 6 else 20 + pool.rn end) || ' days')::interval)::date
from pool
where case_row.id = pool.id and pool.rn between 9 and 12;

-- Numbers allotted: rn 1-8, with the plate and RC at every step.
update public.rto_cases case_row set
  status = 'REGISTERED',
  submitted_at = now() - ((pool.rn + 3) || ' days')::interval,
  registered_at = now() - ((pool.rn + 1) || ' days')::interval,
  registration_number = replace(coalesce(office_row.code, 'KA-01'), '-', '') || 'N' || chr(65 + pool.rn::int)
    || lpad((2000 + pool.rn * 613)::text, 4, '0'),
  plate_vendor = case when pool.rn >= 3 then 'Rosmerta Safety Systems' end,
  plate_order_number = case when pool.rn >= 3 then 'HSRP-' || (880000 + pool.rn * 37)::text end,
  plate_ordered_at = case when pool.rn >= 3 then now() - (pool.rn || ' days')::interval end,
  plate_received_at = case when pool.rn >= 5 then now() - ((pool.rn - 1) || ' days')::interval end,
  plate_fitted_at = case when pool.rn >= 5 then now() - ((pool.rn - 2) || ' days')::interval end,
  plate_fitment_uploaded_at = case when pool.rn >= 7 then now() - ((pool.rn - 3) || ' days')::interval end,
  rc_dispatched_at = case when pool.rn >= 7 then now() - interval '2 days' end,
  rc_tracking = case when pool.rn >= 7 then 'EK' || (548000000 + pool.rn)::text || 'IN' end,
  rc_received_at = case when pool.rn = 8 then now() - interval '1 day' end
from pool, public.rto_cases base
left join public.rto_offices office_row on office_row.id = base.rto_office_id
where case_row.id = pool.id and base.id = pool.id and pool.rn <= 8;

update public.rto_cases case_row
set version = case_row.version + 1, updated_at = now(), last_activity_at = now() - (pool.rn || ' hours')::interval
from pool
where case_row.id = pool.id and pool.rn <= 56;

-- Timeline entries for the stages set above.
insert into public.rto_case_events (organization_id, rto_case_id, event, from_status, to_status, actor_id, note, metadata, created_at)
select case_row.organization_id, case_row.id, step.event, step.from_status, step.to_status,
  coalesce(case_row.assigned_user_id, ctx.mgr), step.note, '{"demo_seed_added": true}'::jsonb, step.at
from public.rto_cases case_row
join ctx on case_row.organization_id = ctx.org
cross join lateral (values
  ('submitted', 'DOCUMENTS', 'SUBMITTED', 'Application ' || case_row.application_number, case_row.submitted_at),
  ('query_raised', 'SUBMITTED', 'QUERY_RAISED', case_row.query_reason, case_row.query_raised_at),
  ('temporary_issued', 'SUBMITTED', 'TEMPORARY', case_row.tr_number, case_row.tr_issued_at),
  ('registered', 'SUBMITTED', 'REGISTERED', case_row.registration_number, case_row.registered_at),
  ('completed', 'REGISTERED', 'COMPLETED', null, case_row.completed_at)
) as step(event, from_status, to_status, note, at)
where step.at is not null
  and case_row.id in (select id from pool where rn <= 26
                      union all
                      select id from public.rto_cases where organization_id = ctx.org and status = 'COMPLETED');

commit;

select status, count(*), count(registration_number), count(tr_number), count(*) filter (where tax_paid_at is not null) as paid
from public.rto_cases case_row
where case_row.organization_id = (select id from public.organizations where name = 'Go Digital Demo Motors (Test Only)')
group by status order by status;
