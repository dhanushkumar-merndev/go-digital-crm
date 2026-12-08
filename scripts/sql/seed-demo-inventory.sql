-- Demo data for the Inventory department, "Go Digital Demo Motors (Test Only)" only.
-- Undo with scripts/sql/unseed-demo-inventory.sql. Re-running is safe: each part skips rows it
-- already made. Seeded rows are marked: stock orders "[demo-seed]" in notes, transfers
-- TR-2612-9xxx, accessories part number TGA-*, request events "[demo-seed]", test drives with
-- start location "[demo-seed]".
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/seed-demo-inventory.sql

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Whitefield Showroom') as wf,
  (select id from public.branches where organization_id = organization_row.id and name = 'Mysuru Showroom') as mys,
  (select id from public.profiles where email = 'inventory-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'inventory-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'sales-consultant@demo.go-digital.invalid') as sc,
  (select id from public.profiles where email = 'client-admin@demo.go-digital.invalid') as admin
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

do $check$
begin
  if (select count(*) from ctx where org is not null and demo is not null and wf is not null and mys is not null
        and mgr is not null and exe is not null and sc is not null and admin is not null) <> 1 then
    raise exception 'Demo organization, branches or demo users not found';
  end if;
end;
$check$;

-- 1. The Inventory Manager covers two showrooms (Bengaluru Demo + Whitefield), set through the
--    Client Admin's user administration RPC so it is checked and audited like a UI change.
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

-- 2. Test-drive fleet papers: registration, insurance, PUC, odometer, service, keys, condition.
with numbered as (
  select fleet_row.stock_unit_id, (row_number() over (order by fleet_row.stock_unit_id))::integer as rn
  from public.test_drive_fleet_vehicles fleet_row, ctx
  where fleet_row.organization_id = ctx.org and fleet_row.retired_at is null
)
update public.test_drive_fleet_vehicles fleet_row set
  registration_number = coalesce(fleet_row.registration_number, 'KA 01 TD ' || lpad((5000 + numbered.rn)::text, 4, '0')),
  registration_date = coalesce(fleet_row.registration_date, current_date - (200 + numbered.rn * 3)::integer),
  insurance_policy_number = coalesce(fleet_row.insurance_policy_number, 'POL-DEMO-' || lpad(numbered.rn::text, 5, '0')),
  insurance_expiry = coalesce(fleet_row.insurance_expiry, case numbered.rn
    when 1 then current_date + 9 when 2 then current_date + 17 when 3 then current_date + 26 when 4 then current_date - 3
    else current_date + 40 + (numbered.rn * 7) % 300 end),
  puc_expiry = coalesce(fleet_row.puc_expiry, case numbered.rn
    when 5 then current_date + 12 when 6 then current_date + 21
    else current_date + 45 + (numbered.rn * 5) % 120 end),
  odometer_km = greatest(coalesce(fleet_row.odometer_km, 0), 800 + numbered.rn * 97),
  fuel_level = coalesce(fleet_row.fuel_level, (array['FULL', 'THREE_QUARTER', 'HALF', 'QUARTER'])[1 + numbered.rn % 4]),
  last_service_at = coalesce(fleet_row.last_service_at, current_date - (20 + numbered.rn % 90)::integer),
  next_service_date = coalesce(fleet_row.next_service_date, case numbered.rn
    when 7 then current_date + 5 when 8 then current_date + 9 else current_date + 40 + numbered.rn % 60 end),
  key_location = coalesce(fleet_row.key_location, 'Key box ' || (1 + numbered.rn % 12)),
  condition = case numbered.rn when 9 then 'NEEDS_CLEANING' when 10 then 'NEEDS_CLEANING'
    when 11 then 'DAMAGED' when 12 then 'IN_SERVICE' else fleet_row.condition end,
  version = fleet_row.version + 1, updated_at = now()
from numbered
where fleet_row.stock_unit_id = numbered.stock_unit_id
  and fleet_row.insurance_expiry is null;

-- 3. Cars on order (future stock) in every state.
create temp table seed_variants on commit drop as
select distinct on (model_row.name || ' ' || variant_row.name) model_row.name || ' ' || variant_row.name as vehicle, variant_row.id
from public.vehicle_variants variant_row
join public.vehicle_models model_row on model_row.id = variant_row.model_id, ctx
where variant_row.organization_id = ctx.org and variant_row.active
order by model_row.name || ' ' || variant_row.name, variant_row.id;

insert into public.stock_orders (organization_id, branch_id, order_number, variant_id, color, quantity,
  received_quantity, expected_at, supplier, po_number, invoice_number, transporter, lr_number, booking_id,
  status, notes, ordered_by, dispatched_at, arrived_at, cancelled_at, cancelled_by, cancel_reason, created_at)
select ctx.org, ctx.demo, spec.order_number, (select id from seed_variants where vehicle = spec.vehicle),
  spec.color, spec.quantity, spec.received, current_date + spec.expected_offset, 'Tata Motors – Pune plant',
  spec.po_number, spec.invoice_number, spec.transporter, spec.lr_number, null, spec.status, '[demo-seed] ' || spec.note,
  case when spec.by_exe then ctx.exe else ctx.mgr end,
  case when spec.status in ('DISPATCHED', 'ARRIVED') then now() - interval '2 days' end,
  case when spec.status = 'ARRIVED' then now() - interval '6 days' end,
  case when spec.status = 'CANCELLED' then now() - interval '10 days' end,
  case when spec.status = 'CANCELLED' then ctx.mgr end,
  case when spec.status = 'CANCELLED' then 'OEM stopped this colour for the quarter' end,
  now() - (spec.age_days || ' days')::interval
from ctx
cross join (values
  ('PO-2612-9001', 'Curvv Creative S DCA', 'Pristine White', 3, 0, 12, 'TML-PO-55120', null, null, null, 'ORDERED', 'Monthly allocation', false, 4),
  ('PO-2612-9002', 'Nexon EV Empowered+ 45', 'Oberon Black', 2, 0, -4, 'TML-PO-55098', null, null, null, 'ORDERED', 'Late from the plant', true, 18),
  ('PO-2612-9003', 'Safari Accomplished+ 7S', 'Ocean Blue', 4, 0, 3, 'TML-PO-55071', 'INV-88231', 'VRL Logistics', 'LR-77120', 'DISPATCHED', 'Festive stock', false, 9),
  ('PO-2612-9004', 'Punch Adventure Rhythm', 'Flame Red', 2, 2, -6, 'TML-PO-55002', 'INV-87990', 'TCI Express', 'LR-76408', 'ARRIVED', 'Received in full', true, 21),
  ('PO-2612-9005', 'Nexon Fearless+ Diesel AMT', 'Daytona Grey', 1, 0, 20, 'TML-PO-54980', null, null, null, 'CANCELLED', 'Cancelled order', false, 25)
) as spec(order_number, vehicle, color, quantity, received, expected_offset, po_number, invoice_number, transporter, lr_number, status, note, by_exe, age_days)
where not exists (select 1 from public.stock_orders where organization_id = ctx.org and order_number = spec.order_number)
  and (select id from seed_variants where vehicle = spec.vehicle) is not null;

-- One order placed for a customer whose variant has no free car; its request moves to In process.
with target as (
  select booking_row.id as booking_id, booking_row.variant_id, booking_row.color, request_row.id as request_id
  from public.bookings booking_row
  join public.inventory_requests request_row on request_row.booking_id = booking_row.id
    and request_row.kind = 'BOOKING_CAR' and request_row.status = 'PENDING', ctx
  where booking_row.organization_id = ctx.org and booking_row.branch_id = ctx.demo
    and booking_row.status in ('CONFIRMED', 'AWAITING_ALLOCATION') and booking_row.variant_id is not null
    and not exists (select 1 from public.stock_orders open_order where open_order.booking_id = booking_row.id
                    and open_order.status in ('ORDERED', 'DISPATCHED'))
    and not exists (select 1 from public.stock_orders where organization_id = ctx.org and order_number = 'PO-2612-9006')
  order by booking_row.expected_delivery_date nulls last, booking_row.id
  limit 1
), inserted as (
  insert into public.stock_orders (organization_id, branch_id, order_number, variant_id, color, quantity,
    received_quantity, expected_at, supplier, po_number, transporter, lr_number, booking_id, status, notes,
    ordered_by, dispatched_at)
  select ctx.org, ctx.demo, 'PO-2612-9006', target.variant_id, target.color, 1, 0, current_date + 6,
    'Tata Motors – Pune plant', 'TML-PO-55133', 'Own carrier', 'LR-77188', target.booking_id, 'DISPATCHED',
    '[demo-seed] Ordered for the customer', ctx.exe, now() - interval '1 day'
  from target, ctx
  returning booking_id
)
update public.inventory_requests request_row set status = 'IN_PROCESS', claimed_by = ctx.exe,
  claimed_at = now() - interval '2 days', version = request_row.version + 1, updated_at = now()
from ctx, target
where request_row.id = target.request_id and exists (select 1 from inserted);
insert into public.inventory_request_events (organization_id, request_id, event, from_status, to_status, actor_id, note)
select ctx.org, request_row.id, 'claimed', 'PENDING', 'IN_PROCESS', ctx.exe, '[demo-seed] Car ordered (PO-2612-9006)'
from public.inventory_requests request_row
join public.stock_orders order_row on order_row.booking_id = request_row.booking_id and order_row.order_number = 'PO-2612-9006', ctx
where request_row.kind = 'BOOKING_CAR' and request_row.status = 'IN_PROCESS'
  and not exists (select 1 from public.inventory_request_events where request_id = request_row.id and note like '[demo-seed]%');

-- 4. Branch transfers in every state.
create temp table seed_units on commit drop as
select unit_row.id, unit_row.branch_id, row_number() over (partition by unit_row.branch_id order by unit_row.id) as rn
from public.stock_units unit_row, ctx
where unit_row.organization_id = ctx.org and unit_row.deleted_at is null and unit_row.stock_class = 'SALE'
  and unit_row.status = 'AVAILABLE' and unit_row.branch_id in (ctx.demo, ctx.wf, ctx.mys)
  and not exists (select 1 from public.stock_transfers open_row where open_row.stock_unit_id = unit_row.id
                  and open_row.status in ('REQUESTED', 'DISPATCHED'));

insert into public.stock_transfers (organization_id, transfer_number, stock_unit_id, from_branch_id, to_branch_id,
  status, origin, reason, needed_by, transporter, eta, previous_unit_status, requested_by, requested_at,
  dispatched_by, dispatched_at, received_by, received_at, closed_reason)
select ctx.org, spec.transfer_number, unit.id, spec.from_branch, spec.to_branch, spec.status, spec.origin, spec.reason,
  case when spec.status = 'REQUESTED' then current_date + 5 end,
  case when spec.status <> 'REQUESTED' then spec.transporter end,
  case when spec.status <> 'REQUESTED' then current_date + spec.eta_offset end,
  'AVAILABLE', spec.requested_by, now() - (spec.age_days || ' days')::interval,
  case when spec.status in ('DISPATCHED', 'RECEIVED', 'REJECTED') then ctx.mgr end,
  case when spec.status in ('DISPATCHED', 'RECEIVED', 'REJECTED') then now() - ((spec.age_days - 1) || ' days')::interval end,
  case when spec.status in ('RECEIVED', 'REJECTED') then ctx.exe end,
  case when spec.status in ('RECEIVED', 'REJECTED') then now() - ((spec.age_days - 3) || ' days')::interval end,
  spec.closed_reason
from ctx
cross join lateral (values
  ('TR-2612-9001', ctx.wf, ctx.demo, 'REQUESTED', 'REQUEST', 'Customer at Bengaluru wants this colour', null, 0, ctx.exe, 1, null::text, 1),
  ('TR-2612-9002', ctx.mys, ctx.demo, 'DISPATCHED', 'SEND', 'Slow stock in Mysuru, demand in Bengaluru', 'Own driver', 2, ctx.mgr, 2, null, 1),
  ('TR-2612-9003', ctx.wf, ctx.demo, 'DISPATCHED', 'REQUEST', 'Needed for a delivery this week', 'VRL Logistics', -1, ctx.exe, 5, null, 2),
  ('TR-2612-9004', ctx.wf, ctx.demo, 'REJECTED', 'SEND', 'Balancing stock between showrooms', 'Own driver', -6, ctx.mgr, 9, 'Arrived with a scratch on the rear bumper', 3),
  ('TR-2612-9005', ctx.wf, ctx.demo, 'CANCELLED', 'REQUEST', 'Customer may want a test drive first', null, 0, ctx.exe, 12, 'Customer chose another colour', 4),
  ('TR-2612-9006', ctx.demo, ctx.mys, 'DISPATCHED', 'SEND', 'Mysuru has two bookings waiting for this variant', 'TCI Express', 3, ctx.mgr, 1, null, 1)
) as spec(transfer_number, from_branch, to_branch, status, origin, reason, transporter, eta_offset, requested_by, age_days, closed_reason, pick)
join lateral (select id from seed_units where branch_id = spec.from_branch and rn = spec.pick + 10) unit on true
where not exists (select 1 from public.stock_transfers where organization_id = ctx.org and transfer_number = spec.transfer_number);

-- A transfer that already arrived: the car is in Bengaluru now.
insert into public.stock_transfers (organization_id, transfer_number, stock_unit_id, from_branch_id, to_branch_id,
  status, origin, reason, transporter, eta, previous_unit_status, requested_by, requested_at, dispatched_by,
  dispatched_at, received_by, received_at)
select ctx.org, 'TR-2612-9007', unit.id, ctx.wf, ctx.demo, 'RECEIVED', 'REQUEST', 'Booked customer wanted Ocean Blue',
  'Own driver', current_date - 8, 'AVAILABLE', ctx.exe, now() - interval '11 days', ctx.mgr, now() - interval '10 days',
  ctx.exe, now() - interval '8 days'
from ctx
join lateral (select id from seed_units where branch_id = ctx.demo and rn = 20) unit on true
where not exists (select 1 from public.stock_transfers where organization_id = ctx.org and transfer_number = 'TR-2612-9007');

update public.stock_units unit_row set status = 'IN_TRANSIT', version = unit_row.version + 1, updated_at = now()
from public.stock_transfers transfer_row
where transfer_row.stock_unit_id = unit_row.id and transfer_row.status = 'DISPATCHED'
  and transfer_row.transfer_number like 'TR-2612-9%' and unit_row.status = 'AVAILABLE';

-- 5. Accessories: remove e2e test leftovers, add a real catalogue with stock in two branches.
delete from public.accessory_stock_movements movement_row using public.accessories accessory_row, ctx
where movement_row.accessory_id = accessory_row.id and accessory_row.organization_id = ctx.org
  and accessory_row.name like 'Floor mats %' and accessory_row.part_number like 'FM-%';
delete from public.accessory_branch_stock stock_row using public.accessories accessory_row, ctx
where stock_row.accessory_id = accessory_row.id and accessory_row.organization_id = ctx.org
  and accessory_row.name like 'Floor mats %' and accessory_row.part_number like 'FM-%';
delete from public.booking_accessories item_row using public.accessories accessory_row, ctx
where item_row.accessory_id = accessory_row.id and accessory_row.organization_id = ctx.org
  and accessory_row.name like 'Floor mats %' and accessory_row.part_number like 'FM-%';
delete from public.accessories accessory_row using ctx
where accessory_row.organization_id = ctx.org and accessory_row.name like 'Floor mats %' and accessory_row.part_number like 'FM-%';

insert into public.accessories (organization_id, name, part_number, category, price, stock_quantity, oem, active)
select ctx.org, spec.name, spec.part, spec.category, spec.price, 0, true, true
from ctx
cross join (values
  ('3D floor mats (set of 5)', 'TGA-INT-1001', 'INTERIOR', 3490),
  ('Premium seat covers', 'TGA-INT-1002', 'INTERIOR', 8990),
  ('Boot organiser', 'TGA-INT-1003', 'INTERIOR', 1990),
  ('Sunshades (set of 4)', 'TGA-INT-1004', 'INTERIOR', 1490),
  ('Steering wheel cover', 'TGA-INT-1005', 'INTERIOR', 990),
  ('Chrome door visors', 'TGA-EXT-2001', 'EXTERIOR', 2790),
  ('Body side moulding', 'TGA-EXT-2002', 'EXTERIOR', 3290),
  ('Mud flaps (set of 4)', 'TGA-EXT-2003', 'EXTERIOR', 890),
  ('Roof rails', 'TGA-EXT-2004', 'EXTERIOR', 9990),
  ('Rear spoiler', 'TGA-EXT-2005', 'EXTERIOR', 6490),
  ('Bumper corner protectors', 'TGA-EXT-2006', 'EXTERIOR', 1290),
  ('Reverse parking camera', 'TGA-ELE-3001', 'ELECTRICAL', 7490),
  ('Dash camera (front + rear)', 'TGA-ELE-3002', 'ELECTRICAL', 11990),
  ('Wireless phone charger', 'TGA-ELE-3003', 'ELECTRICAL', 3990),
  ('Ambient lighting kit', 'TGA-ELE-3004', 'ELECTRICAL', 4990),
  ('Tyre pressure monitor', 'TGA-ELE-3005', 'ELECTRICAL', 5490),
  ('Car care kit', 'TGA-CAR-4001', 'CAR_CARE', 1890),
  ('Ceramic coating', 'TGA-CAR-4002', 'CAR_CARE', 14990),
  ('Paint protection film (front)', 'TGA-CAR-4003', 'CAR_CARE', 18990),
  ('Car body cover', 'TGA-CAR-4004', 'CAR_CARE', 2190),
  ('Fire extinguisher', 'TGA-SAF-5001', 'SAFETY_UTILITY', 1490),
  ('First aid kit', 'TGA-SAF-5002', 'SAFETY_UTILITY', 790),
  ('Tyre inflator', 'TGA-SAF-5003', 'SAFETY_UTILITY', 2990),
  ('Anti-theft steering lock', 'TGA-SAF-5004', 'SAFETY_UTILITY', 2490)
) as spec(name, part, category, price)
on conflict (organization_id, part_number) do nothing;

insert into public.accessory_branch_stock (accessory_id, branch_id, organization_id, quantity, reorder_level)
select accessory_row.id, branch_id, ctx.org,
  case when branch_id = ctx.demo then (array[2, 14, 9, 22, 30, 1, 11, 40, 6, 3, 18, 7, 5, 16, 12, 4, 25, 8, 2, 13, 19, 28, 10, 6])[position_number]
       else (array[8, 6, 4, 10, 12, 5, 7, 15, 2, 1, 9, 3, 2, 8, 6, 3, 10, 2, 1, 5, 9, 12, 6, 4])[position_number] end,
  case when position_number in (1, 6, 10, 19) then 4 else 3 end
from ctx
join lateral (select accessory_row.*, row_number() over (order by accessory_row.part_number) as position_number
              from public.accessories accessory_row
              where accessory_row.organization_id = ctx.org and accessory_row.part_number like 'TGA-%') accessory_row on true
cross join lateral unnest(array[ctx.demo, ctx.wf]) as branch_id
on conflict (accessory_id, branch_id) do nothing;

insert into public.accessory_stock_movements (organization_id, accessory_id, branch_id, movement_type,
  quantity_change, quantity_after, reason, actor_id, created_at)
select ctx.org, stock_row.accessory_id, stock_row.branch_id, 'RECEIVED', stock_row.quantity, stock_row.quantity,
  'Opening stock · supplier invoice TGA-INV-2611', ctx.mgr, now() - interval '20 days'
from public.accessory_branch_stock stock_row
join public.accessories accessory_row on accessory_row.id = stock_row.accessory_id, ctx
where accessory_row.organization_id = ctx.org and accessory_row.part_number like 'TGA-%' and stock_row.quantity > 0
  and not exists (select 1 from public.accessory_stock_movements where accessory_id = stock_row.accessory_id
                  and branch_id = stock_row.branch_id);

-- Accessories sold on booked cars: ordered, reserved and fitted.
with picked as (
  select booking_row.id as booking_id, row_number() over (order by booking_row.expected_delivery_date, booking_row.id) as rn
  from public.bookings booking_row, ctx
  where booking_row.organization_id = ctx.org and booking_row.branch_id = ctx.demo and booking_row.deleted_at is null
    and booking_row.status in ('CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED', 'READY_FOR_DELIVERY')
  limit 8
), lines as (
  select picked.booking_id, picked.rn, accessory_row.id as accessory_id, accessory_row.price,
    case when picked.rn <= 3 then 'ORDERED' when picked.rn <= 6 then 'ALLOCATED' else 'FITTED' end as status
  from picked
  join lateral (select * from public.accessories, ctx
                where organization_id = ctx.org and part_number like 'TGA-%'
                order by part_number offset (picked.rn * 3) % 20 limit 2) accessory_row on true
)
insert into public.booking_accessories (organization_id, booking_id, accessory_id, quantity, unit_price, status, fitted_by, fitted_at)
select ctx.org, lines.booking_id, lines.accessory_id, 1, lines.price, lines.status,
  case when lines.status = 'FITTED' then ctx.exe end,
  case when lines.status = 'FITTED' then now() - interval '3 days' end
from lines, ctx
where not exists (select 1 from public.booking_accessories existing_row
                  join public.accessories existing_accessory on existing_accessory.id = existing_row.accessory_id
                  where existing_row.booking_id = lines.booking_id and existing_accessory.part_number like 'TGA-%');

update public.accessory_branch_stock stock_row set quantity = greatest(stock_row.quantity - 1, 0), version = stock_row.version + 1
from public.booking_accessories item_row
join public.accessories accessory_row on accessory_row.id = item_row.accessory_id, ctx
where item_row.accessory_id = stock_row.accessory_id and stock_row.branch_id = ctx.demo
  and accessory_row.part_number like 'TGA-%' and item_row.status = 'FITTED'
  and not exists (select 1 from public.accessory_stock_movements where booking_accessory_id = item_row.id);
insert into public.accessory_stock_movements (organization_id, accessory_id, branch_id, movement_type,
  quantity_change, quantity_after, booking_accessory_id, reason, actor_id, created_at)
select ctx.org, item_row.accessory_id, ctx.demo, 'FITTED', -1, stock_row.quantity, item_row.id,
  booking_row.booking_number, ctx.exe, now() - interval '3 days'
from public.booking_accessories item_row
join public.accessories accessory_row on accessory_row.id = item_row.accessory_id
join public.bookings booking_row on booking_row.id = item_row.booking_id
join public.accessory_branch_stock stock_row on stock_row.accessory_id = item_row.accessory_id, ctx
where stock_row.branch_id = ctx.demo and accessory_row.part_number like 'TGA-%' and item_row.status = 'FITTED'
  and not exists (select 1 from public.accessory_stock_movements where booking_accessory_id = item_row.id);

-- 6. Requests being worked: some taken by the executive and the manager, one marked failed.
with open_requests as (
  select request_row.id, row_number() over (order by request_row.created_at, request_row.id) as rn
  from public.inventory_requests request_row, ctx
  where request_row.organization_id = ctx.org and request_row.kind = 'BOOKING_CAR' and request_row.status = 'PENDING'
    and request_row.branch_id = ctx.demo and request_row.claimed_by is null
    and not exists (select 1 from public.inventory_request_events where request_id = request_row.id and note like '[demo-seed]%')
  limit 7
), updated as (
  update public.inventory_requests request_row set
    status = case when open_requests.rn = 7 then 'FAILED' else 'IN_PROCESS' end,
    claimed_by = case when open_requests.rn in (5, 6) then ctx.mgr else ctx.exe end,
    claimed_at = now() - ((open_requests.rn) || ' hours')::interval,
    closed_by = case when open_requests.rn = 7 then ctx.exe end,
    closed_at = case when open_requests.rn = 7 then now() - interval '1 hour' end,
    outcome_note = case when open_requests.rn = 7 then 'Colour not produced this quarter; Sales asked to offer another' end,
    version = request_row.version + 1, updated_at = now()
  from open_requests, ctx
  where request_row.id = open_requests.id
  returning request_row.id, request_row.status, request_row.claimed_by
)
insert into public.inventory_request_events (organization_id, request_id, event, from_status, to_status, actor_id, note)
select ctx.org, updated.id, case when updated.status = 'FAILED' then 'failed' else 'claimed' end, 'PENDING',
  updated.status, updated.claimed_by, '[demo-seed] ' || case when updated.status = 'FAILED' then 'Marked failed' else 'Taken' end
from updated, ctx;

-- 7. Two test drives booked with "Inventory will assign the car" (they open test-drive requests).
grant select on ctx, seed_variants to authenticated;
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-00000000d5ed', ctx.sc, now(), now(), 'aal2' from ctx
on conflict (id) do nothing;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', ctx.sc, 'role', 'authenticated', 'aal', 'aal2',
  'session_id', '00000000-0000-4000-8000-00000000d5ed')::text, true) from ctx;
select public.create_test_drive(lead_row.id, null, date_trunc('hour', now()) + make_interval(days => 1 + lead_row.rn::int, hours => 2),
  45, null, jsonb_build_object('label', '[demo-seed] Showroom'), null, gen_random_uuid(),
  (select id from seed_variants where vehicle = case lead_row.rn when 1 then 'Nexon EV Empowered+ 45' else 'Curvv Creative S DCA' end))
from (
  select lead_row.id, row_number() over (order by lead_row.created_at desc, lead_row.id) as rn
  from public.leads lead_row, ctx
  where lead_row.organization_id = ctx.org and lead_row.assigned_user_id = ctx.sc and lead_row.customer_id is not null
    and lead_row.branch_id = ctx.demo and lead_row.deleted_at is null and lead_row.lifecycle_status <> 'Lost'
    and not exists (select 1 from public.test_drive_appointments appointment_row
                    where appointment_row.lead_id = lead_row.id and appointment_row.status in ('SCHEDULED', 'ACTIVE'))
  limit 2
) lead_row
where not exists (select 1 from public.test_drive_appointments appointment_row, ctx
                  where appointment_row.organization_id = ctx.org and appointment_row.start_location ->> 'label' = '[demo-seed] Showroom'
                    and appointment_row.status = 'SCHEDULED');
reset role;
select set_config('request.jwt.claims', '', true);
delete from auth.sessions where id = '00000000-0000-4000-8000-00000000d5ed';

select 'seeded' as result,
  (select count(*) from public.stock_orders, ctx where organization_id = ctx.org and notes like '[demo-seed]%') as orders,
  (select count(*) from public.stock_transfers, ctx where organization_id = ctx.org and transfer_number like 'TR-2612-9%') as transfers,
  (select count(*) from public.accessories, ctx where organization_id = ctx.org and part_number like 'TGA-%') as accessories,
  (select count(*) from public.inventory_requests, ctx where organization_id = ctx.org and kind = 'TEST_DRIVE_CAR' and status = 'PENDING') as test_drive_requests,
  (select count(*) from public.test_drive_fleet_vehicles, ctx where organization_id = ctx.org and insurance_expiry is not null) as fleet_with_papers;
commit;
