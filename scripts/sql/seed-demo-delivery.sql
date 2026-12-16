-- Demo data for the Delivery desk, "Go Digital Demo Motors (Test Only)" only.
-- Undo with scripts/sql/unseed-demo-delivery.sql.
--
-- Before changing anything the seed writes one delivery_case_events row (event 'demo_seed') per
-- case of the organization, holding the case row, its checklist and its PDI; the unseed restores
-- from that snapshot. Payments it adds carry a reference starting 'DEMO-DLV-', slots the note
-- 'demo_seed', and events it adds metadata "demo_seed_added". Run it once; a second run stops
-- with "already seeded".
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/seed-demo-delivery.sql
--
-- What it gives the desk, using only cars the Inventory, Finance, Insurance and RTO desks have
-- already cleared (no other desk's data is touched):
--   * cars Ready: paid, PDI passed by a named technician, preparation and papers done; most have a
--     slot in a delivery bay over the next ten days (today and tomorrow included), some with the
--     customer told, two let through by the Delivery Manager with the balance still due;
--   * cars Preparing at every step: PDI with an open defect, PDI half done, paid but papers
--     pending, waiting only on the money;
--   * a few slots booked for cars another desk still blocks (shown as not ready on the planner);
--   * recent deliveries with a full handover record and a gate pass, each on a used slot;
--   * the Delivery Executive owning about half of the open work, so My cases is not empty.

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.profiles where email = 'delivery-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'delivery-executive@demo.go-digital.invalid') as exe
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

do $check$
begin
  if (select count(*) from ctx where org is not null and mgr is not null and exe is not null) <> 1 then
    raise exception 'Demo organization or Delivery demo users not found';
  end if;
  if exists (select 1 from public.delivery_case_events event_row, ctx
             where event_row.organization_id = ctx.org and event_row.event = 'demo_seed') then
    raise exception 'Delivery demo data is already seeded; run unseed-demo-delivery.sql first';
  end if;
end;
$check$;

-- Snapshot every case with its checklist and PDI.
insert into public.delivery_case_events (organization_id, delivery_case_id, event, metadata)
select case_row.organization_id, case_row.id, 'demo_seed',
  jsonb_build_object('case', to_jsonb(case_row),
    'checklist', coalesce((select jsonb_agg(to_jsonb(item_row)) from public.delivery_checklist_items item_row
                           where item_row.delivery_id = case_row.id), '[]'::jsonb),
    'pdi', (select to_jsonb(pdi_row) from public.pdi_inspections pdi_row where pdi_row.delivery_id = case_row.id),
    'pdi_items', coalesce((select jsonb_agg(to_jsonb(point_row)) from public.pdi_checklist_items point_row
                           join public.pdi_inspections pdi_row on pdi_row.id = point_row.inspection_id
                           where pdi_row.delivery_id = case_row.id), '[]'::jsonb))
from public.delivery_cases case_row, ctx
where case_row.organization_id = ctx.org;

-- Open cars the other desks have cleared (car, loan, insurance, number, accessories), numbered.
create temp table pick on commit drop as
select case_row.id, case_row.branch_id, case_row.booking_id,
  row_number() over (order by case_row.created_at, case_row.id) as n
from public.delivery_cases case_row, ctx
where case_row.organization_id = ctx.org and case_row.deleted_at is null and case_row.status = 'PREPARING'
  and not exists (
    select 1 from jsonb_array_elements(app_private.delivery_readiness(case_row) -> 'lines') line
    where not (line ->> 'ok')::boolean
      and line ->> 'key' in ('CAR', 'FINANCE', 'INSURANCE', 'REGISTRATION', 'ACCESSORIES'));

-- What each one becomes.
--   1-12  READY (1-2 with the balance overridden by the manager, the rest paid)
--   13-18 PREPARING, paid, PDI has an open defect
--   19-23 PREPARING, PDI half done, not paid
--   24-26 PREPARING, PDI passed and papers done, waiting only on the money
create temp table plan on commit drop as
select pick.*,
  case when n <= 12 then 'READY' when n <= 18 then 'DEFECT' when n <= 23 then 'HALF'
       when n <= 26 then 'MONEY' else 'LEAVE' end as stage,
  case when n % 2 = 0 then (select exe from ctx) else (select mgr from ctx) end as owner
from pick;

-- Owners.
update public.delivery_cases case_row
set assigned_user_id = plan.owner, claimed_at = coalesce(case_row.claimed_at, now() - interval '3 days'),
    last_activity_at = now() - (plan.n || ' hours')::interval
from plan where plan.id = case_row.id and plan.stage <> 'LEAVE';

-- The Executive also takes some untaken cases waiting for a car.
update public.delivery_cases case_row
set assigned_user_id = ctx.exe, claimed_at = now() - interval '1 day'
from ctx
where case_row.id in (
  select waiting_row.id from public.delivery_cases waiting_row
  where waiting_row.organization_id = ctx.org and waiting_row.status = 'WAITING'
    and waiting_row.assigned_user_id is null and waiting_row.deleted_at is null
  order by waiting_row.created_at desc limit 8);

-- Money: pay off everything still due on the paid ones.
insert into public.booking_payments (organization_id, branch_id, booking_id, amount, payment_mode,
  reference, notes, received_at, received_by, request_id)
select booking_row.organization_id, booking_row.branch_id, booking_row.id,
  (app_private.delivery_payment_position(case_row) ->> 'due_now')::numeric,
  (array['BANK_TRANSFER', 'UPI', 'CHEQUE'])[1 + plan.n % 3],
  'DEMO-DLV-' || lpad(plan.n::text, 3, '0'), 'Balance before delivery',
  now() - ((plan.n % 5) || ' days')::interval, ctx.mgr, gen_random_uuid()
from plan
join public.delivery_cases case_row on case_row.id = plan.id
join public.bookings booking_row on booking_row.id = case_row.booking_id
cross join ctx
where (plan.stage in ('READY', 'DEFECT') and plan.n > 2)
  and (app_private.delivery_payment_position(case_row) ->> 'due_now')::numeric > 0;

-- Two ready cars go with the balance still due, allowed by the manager.
update public.delivery_cases case_row
set payment_override_at = now() - interval '1 day', payment_override_by = ctx.mgr,
    payment_override_reason = case plan.n
      when 1 then 'Corporate fleet order: company pays on invoice within 7 days'
      else 'Loan top-up confirmed by the bank on call; DO copy to follow' end
from plan, ctx where plan.id = case_row.id and plan.n <= 2;

-- PDI and checklists.
do $work$
declare
  row record;
  inspection uuid;
  technicians text[] := array['Ravi Kumar (Workshop)', 'Imran Pasha (Workshop)', 'Suresh Gowda (PDI bay)'];
begin
  for row in select * from plan where stage <> 'LEAVE' loop
    inspection := app_private.ensure_delivery_pdi(row.id);
    perform app_private.ensure_delivery_checklist(row.id);
    update public.pdi_inspections
    set inspector_id = (select owner from plan where id = row.id),
        technician_name = technicians[1 + row.n % 3],
        status = case row.stage when 'DEFECT' then 'DEFECTS_FOUND' when 'HALF' then 'IN_PROGRESS' else 'PASSED' end,
        completed_at = case when row.stage in ('READY', 'MONEY') then now() - ((row.n % 4) || ' days')::interval end,
        completed_by = case when row.stage in ('READY', 'MONEY') then (select owner from plan where id = row.id) end,
        overall_notes = case row.stage when 'DEFECT' then 'Rear bumper scuff sent to the body shop' end,
        updated_at = now()
    where id = inspection;
    update public.pdi_checklist_items point_row
    set status = case
          when row.stage in ('READY', 'MONEY') then
            case when point_row.item_name like 'Paint finish%' and row.n % 3 = 0 then 'RECTIFIED' else 'PASSED' end
          when row.stage = 'DEFECT' then
            case when point_row.item_name like 'Paint finish%' then 'FAILED'
                 when point_row.item_name like 'Reverse parking%' and row.n % 2 = 0 then 'FAILED'
                 else 'PASSED' end
          else case when point_row.category in ('EXTERIOR', 'INTERIOR') then 'PASSED' else 'PENDING' end
        end,
        defect_notes = case
          when point_row.item_name like 'Paint finish%' and (row.stage = 'DEFECT' or (row.stage in ('READY', 'MONEY') and row.n % 3 = 0))
            then 'Scuff on the rear bumper, polished out'
          when point_row.item_name like 'Reverse parking%' and row.stage = 'DEFECT' and row.n % 2 = 0
            then 'Left rear sensor not beeping; sensor on order'
        end,
        inspected_at = now() - ((row.n % 4) || ' days')::interval, updated_at = now()
    where point_row.inspection_id = inspection;
    update public.delivery_checklist_items item_row
    set completed = case
          when row.stage in ('READY', 'MONEY') then not item_row.optional or row.n % 2 = 0
          when row.stage = 'DEFECT' then item_row.category = 'DOCUMENTS'
          else false end,
        not_applicable = row.stage in ('READY', 'MONEY') and item_row.optional and row.n % 2 = 1,
        completed_at = case when row.stage in ('READY', 'MONEY', 'DEFECT') then now() - interval '1 day' end,
        completed_by = case when row.stage in ('READY', 'MONEY', 'DEFECT') then (select owner from plan where id = row.id) end,
        version = item_row.version + 1, updated_at = now()
    where item_row.delivery_id = row.id and item_row.retired_at is null;
  end loop;
end;
$work$;

-- Ready (the car trigger moves the car and the booking to ready for delivery).
update public.delivery_cases case_row
set status = 'READY', ready_at = now() - ((plan.n % 3) || ' days')::interval, version = case_row.version + 1,
    updated_at = now()
from plan where plan.id = case_row.id and plan.stage = 'READY';

-- Slots, one car per bay per hour, never two on one bay at once: ready cars 1-10 over the next
-- ten days (two today, two tomorrow), and three blocked cars with a tentative slot.
create temp table slot_plan on commit drop as
with bays as (
  select bay_row.id as bay_id, bay_row.branch_id,
    row_number() over (partition by bay_row.branch_id order by bay_row.sort_order, bay_row.name) as bay_n
  from public.delivery_bays bay_row, ctx
  where bay_row.organization_id = ctx.org and bay_row.active
), wanted as (
  select plan.id, plan.branch_id, plan.n,
    row_number() over (partition by plan.branch_id order by plan.n) as k
  from plan where plan.stage = 'READY' and plan.n <= 10
  union all
  select blocked.id, blocked.branch_id, 100 + blocked.r, 20 + blocked.r
  from (select case_row.id, case_row.branch_id, row_number() over (order by case_row.created_at desc) as r
        from public.delivery_cases case_row, ctx
        where case_row.organization_id = ctx.org and case_row.status = 'PREPARING'
          and case_row.deleted_at is null and case_row.id not in (select id from pick)) blocked
  where blocked.r <= 3
)
select wanted.id, wanted.branch_id, wanted.n, bays.bay_id,
  (((current_date + ((wanted.k - 1) / 2)::int)::timestamp + time '11:00'
    + ((((wanted.k - 1) % 2) * 6) || ' hours')::interval) at time zone 'Asia/Kolkata') as starts_at
from wanted
join bays on bays.branch_id = wanted.branch_id and bays.bay_n = 1 + (wanted.k % 2);

insert into public.delivery_slots (organization_id, branch_id, delivery_case_id, bay_id, starts_at, ends_at,
  status, customer_informed_at, informed_channel, informed_by, note, created_by, created_at)
select ctx.org, slot_plan.branch_id, slot_plan.id, slot_plan.bay_id, slot_plan.starts_at,
  slot_plan.starts_at + interval '1 hour', 'BOOKED',
  case when slot_plan.n < 100 and slot_plan.n % 2 = 1 then now() - interval '5 hours' end,
  case when slot_plan.n < 100 and slot_plan.n % 2 = 1 then (array['CALL', 'WHATSAPP'])[1 + slot_plan.n % 2] end,
  case when slot_plan.n < 100 and slot_plan.n % 2 = 1 then ctx.mgr end,
  'demo_seed', ctx.mgr, now() - interval '1 day'
from slot_plan, ctx;

-- Recent deliveries get a full handover record, a gate pass and the slot they used.
create temp table delivered_pick on commit drop as
select case_row.id, case_row.branch_id, case_row.delivered_at,
  row_number() over (order by case_row.delivered_at desc) as n
from public.delivery_cases case_row, ctx
where case_row.organization_id = ctx.org and case_row.status = 'DELIVERED' and case_row.deleted_at is null
  and case_row.delivered_at is not null and case_row.gate_pass_number is null;
delete from delivered_pick where n > 40;

do $handover$
declare
  row record;
  case_row public.delivery_cases%rowtype;
begin
  for row in select * from delivered_pick order by delivered_at loop
    select * into case_row from public.delivery_cases where id = row.id;
    update public.delivery_cases
    set gate_pass_number = app_private.next_delivery_gate_pass(case_row),
        delivered_by = coalesce(assigned_user_id, (select mgr from ctx)),
        odometer_km = 8 + row.n % 30,
        fuel_level = (array['QUARTER', 'HALF', 'HALF', 'FULL'])[1 + row.n % 4],
        keys_handed = 2, walkaround_done = true, app_setup_done = row.n % 3 <> 0,
        first_service_due = (row.delivered_at at time zone 'Asia/Kolkata')::date + 30,
        received_by_name = (select customer_row.full_name from public.customers customer_row
                            where customer_row.id = case_row.customer_id),
        handed_documents = array['INVOICE', 'INSURANCE_POLICY', 'RC_OR_TR', 'FORM_22', 'WARRANTY_BOOK',
                                 'OWNERS_MANUAL', 'SECOND_KEY'],
        ready_at = coalesce(ready_at, row.delivered_at - interval '2 days'),
        promised_date = coalesce(promised_date, (row.delivered_at at time zone 'Asia/Kolkata')::date
                                                - (row.n % 4 - 1)::int)
    where id = row.id;
  end loop;
end;
$handover$;

insert into public.delivery_slots (organization_id, branch_id, delivery_case_id, bay_id, starts_at, ends_at,
  status, customer_informed_at, informed_channel, informed_by, note, created_by, created_at, closed_at)
select ctx.org, delivered_pick.branch_id, delivered_pick.id, bay.id,
  date_trunc('hour', delivered_pick.delivered_at) - interval '30 minutes',
  date_trunc('hour', delivered_pick.delivered_at) + interval '30 minutes', 'USED',
  delivered_pick.delivered_at - interval '1 day', 'CALL', ctx.mgr, 'demo_seed', ctx.mgr,
  delivered_pick.delivered_at - interval '2 days', delivered_pick.delivered_at
from delivered_pick, ctx,
  lateral (select bay_row.id from public.delivery_bays bay_row
           where bay_row.branch_id = delivered_pick.branch_id and bay_row.active
           order by bay_row.sort_order, bay_row.name offset (delivered_pick.n % 2) limit 1) bay;

-- The timeline of what the seed did.
insert into public.delivery_case_events (organization_id, delivery_case_id, event, from_status, to_status,
  actor_id, note, metadata, created_at)
select ctx.org, plan.id, event.name, event.from_status, event.to_status, plan.owner, event.note,
  jsonb_build_object('demo_seed_added', true), now() - event.ago
from plan, ctx,
  lateral (values
    ('taken', null::text, null::text, null::text, interval '3 days', true),
    ('pdi_started', null, null, null, interval '2 days 4 hours', true),
    ('pdi_passed', null, null, 'Checked by the workshop', interval '2 days', plan.stage in ('READY', 'MONEY')),
    ('pdi_saved', null, null, 'Defect noted: rear bumper scuff', interval '2 days', plan.stage = 'DEFECT'),
    ('checklist_updated', null, null, null, interval '1 day 6 hours', plan.stage in ('READY', 'MONEY', 'DEFECT')),
    ('payment_override', null, null, 'Balance allowed by the Delivery Manager', interval '1 day', plan.n <= 2),
    ('ready', 'PREPARING', 'READY', null, interval '1 day', plan.stage = 'READY')
  ) as event(name, from_status, to_status, note, ago, wanted)
where plan.stage <> 'LEAVE' and event.wanted;

insert into public.delivery_case_events (organization_id, delivery_case_id, event, actor_id, note, metadata, created_at)
select ctx.org, slot_plan.id, 'slot_booked', ctx.mgr,
  to_char(slot_plan.starts_at at time zone 'Asia/Kolkata', 'DD Mon, HH24:MI'),
  jsonb_build_object('demo_seed_added', true), now() - interval '1 day'
from slot_plan, ctx;

insert into public.delivery_case_events (organization_id, delivery_case_id, event, from_status, to_status,
  actor_id, note, metadata, created_at)
select ctx.org, delivered_pick.id, 'delivered', 'READY', 'DELIVERED', ctx.mgr,
  'Gate pass ' || case_row.gate_pass_number, jsonb_build_object('demo_seed_added', true), delivered_pick.delivered_at
from delivered_pick join public.delivery_cases case_row on case_row.id = delivered_pick.id, ctx;

select
  (select count(*) from plan where stage = 'READY') as ready,
  (select count(*) from plan where stage in ('DEFECT', 'HALF', 'MONEY')) as preparing_worked,
  (select count(*) from slot_plan) as slots_booked,
  (select count(*) from delivered_pick) as handovers;

commit;
