-- Inventory end-to-end flows against the local database, as the real demo users, inside one
-- transaction that is rolled back (nothing is kept). Needs the demo organization
-- "Go Digital Demo Motors (Test Only)" and scripts/sql/seed-demo-inventory.sql.
--
--   npm run test:inventory:sql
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
  (select id from public.profiles where email = 'inventory-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'inventory-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'sales-consultant@demo.go-digital.invalid') as sc
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx where org is not null and demo is not null and wf is not null) = 1,
  'demo organization and branches exist');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-00000000e001'::uuid, mgr, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e002'::uuid, exe, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e003'::uuid, sc, now(), now(), 'aal2'::auth.aal_level from ctx;
create temp table t(k text primary key, v jsonb);
grant select on ctx to authenticated;
grant all on t to authenticated;
set local role authenticated;

-- ------------------------------------------------------------------ test-drive fleet
select pg_temp.act_as((select sc from ctx), '00000000-0000-4000-8000-00000000e003');
insert into t select 'drive', public.create_test_drive(
  (select lead_row.id from public.leads lead_row, ctx where lead_row.organization_id = ctx.org
     and lead_row.assigned_user_id = ctx.sc and lead_row.customer_id is not null and lead_row.branch_id = ctx.demo
     and lead_row.deleted_at is null and lead_row.lifecycle_status <> 'Lost' order by lead_row.created_at limit 1),
  null, date_trunc('hour', now()) + interval '3 days 4 hours', 45, null, null, null, gen_random_uuid(),
  (select variant_row.id from public.vehicle_variants variant_row
   join public.vehicle_models model_row on model_row.id = variant_row.model_id, ctx
   where variant_row.organization_id = ctx.org and variant_row.active and model_row.name = 'Nexon EV' limit 1));
select pg_temp.expect((select (v ->> 'waiting_for_car')::boolean from t where k = 'drive'), 'a test drive can be booked without a car');
select pg_temp.act_as((select exe from ctx), '00000000-0000-4000-8000-00000000e002');
insert into t select 'drive_request', to_jsonb(request_row) from public.inventory_requests request_row
where request_row.test_drive_appointment_id = ((select v from t where k = 'drive') ->> 'appointment_id')::uuid;
reset role;
select pg_temp.expect((select v ->> 'kind' = 'TEST_DRIVE_CAR' and v ->> 'status' = 'PENDING' from t where k = 'drive_request'),
  'booking without a car opens a test-drive car request');
select pg_temp.expect_error(format('update public.test_drive_appointments set status = %L where id = %L', 'ACTIVE',
  (select v ->> 'appointment_id' from t where k = 'drive')), 'TEST_DRIVE_WAITING_FOR_CAR', 'a drive without a car cannot start');
set local role authenticated;
insert into t select 'candidates', public.get_fleet_assign_candidates((select (v ->> 'id')::uuid from t where k = 'drive_request'));
select pg_temp.expect((select (v -> 'candidates' -> 0 ->> 'same_model')::boolean from t where k = 'candidates'),
  'fleet candidates list the requested model first');
insert into t select 'assigned', public.assign_fleet_car((select (v ->> 'id')::uuid from t where k = 'drive_request'),
  (select (v ->> 'version')::int from t where k = 'drive_request'),
  (select (c ->> 'stock_unit_id')::uuid from t, jsonb_array_elements(v -> 'candidates') c where k = 'candidates' and (c ->> 'ready')::boolean limit 1));
reset role;
select pg_temp.expect((select request_row.status = 'DONE' and appointment_row.stock_unit_id is not null
  and appointment_row.vehicle_registration is not null
  from public.inventory_requests request_row join public.test_drive_appointments appointment_row
    on appointment_row.id = request_row.test_drive_appointment_id
  where request_row.id = (select (v ->> 'id')::uuid from t where k = 'drive_request')),
  'assigning a fleet car sets car and registration, and closes the request');
set local role authenticated;
select pg_temp.expect_error(format('select public.retire_fleet_vehicle(%L, 1, %L)',
  (select v ->> 'stock_unit_id' from t where k = 'assigned'), 'Testing retire'), 'INVENTORY_LEAD_REQUIRED',
  'only the manager can retire a fleet car');
select pg_temp.expect((select (public.get_test_drive_fleet_page() -> 'kpis' ->> 'total')::int > 0), 'fleet page lists the fleet');

-- ------------------------------------------------------------------ stock transfers
select pg_temp.act_as((select exe from ctx), '00000000-0000-4000-8000-00000000e002');
insert into t select 'transfer_candidates', public.get_transfer_request_candidates((select demo from ctx), null);
insert into t select 'transfer', public.create_stock_transfer(
  (select (c ->> 'stock_unit_id')::uuid from t, jsonb_array_elements(v) c, ctx where k = 'transfer_candidates'
     and (c ->> 'branch_id')::uuid = ctx.wf limit 1), (select demo from ctx), 'REQUEST', 'Customer wants this colour');
select pg_temp.expect((select v ->> 'status' = 'REQUESTED' from t where k = 'transfer'), 'a branch can request a car from another branch');
select pg_temp.expect_error(format('select public.update_stock_transfer(%L, 1, %L)', (select v ->> 'id' from t where k = 'transfer'), 'DISPATCH'),
  'TRANSFER_SENDING_BRANCH_ONLY', 'only the branch holding the car can dispatch it');
select pg_temp.act_as((select mgr from ctx), '00000000-0000-4000-8000-00000000e001');
select public.update_stock_transfer((select (v ->> 'id')::uuid from t where k = 'transfer'), 1, 'DISPATCH', null, 'Own driver', current_date + 1);
reset role;
select pg_temp.expect((select unit_row.status = 'IN_TRANSIT' from public.stock_transfers transfer_row
  join public.stock_units unit_row on unit_row.id = transfer_row.stock_unit_id
  where transfer_row.id = (select (v ->> 'id')::uuid from t where k = 'transfer')), 'a dispatched car is in transit');
set local role authenticated;
select pg_temp.act_as((select exe from ctx), '00000000-0000-4000-8000-00000000e002');
select public.update_stock_transfer((select (v ->> 'id')::uuid from t where k = 'transfer'), 2, 'RECEIVE');
reset role;
select pg_temp.expect((select unit_row.status = 'AVAILABLE' and unit_row.branch_id = ctx.demo
    and exists (select 1 from public.stock_movements movement_row where movement_row.stock_unit_id = unit_row.id
                and movement_row.movement_type = 'BRANCH_TRANSFER' and movement_row.reason like transfer_row.transfer_number || '%')
  from public.stock_transfers transfer_row join public.stock_units unit_row on unit_row.id = transfer_row.stock_unit_id, ctx
  where transfer_row.id = (select (v ->> 'id')::uuid from t where k = 'transfer')),
  'accepting moves the car into the branch and logs the movement');

-- ------------------------------------------------------------------ accessories
-- Picked as the setup user: bookings are not readable to inventory roles through RLS.
insert into t select 'accessory', to_jsonb(accessory_row) from public.accessories accessory_row, ctx
where accessory_row.organization_id = ctx.org and accessory_row.active order by accessory_row.part_number limit 1;
insert into t select 'booking', to_jsonb(booking_row) from public.bookings booking_row, ctx
where booking_row.organization_id = ctx.org and booking_row.branch_id = ctx.demo and booking_row.status = 'CONFIRMED'
  and booking_row.deleted_at is null limit 1;
set local role authenticated;
select pg_temp.act_as((select exe from ctx), '00000000-0000-4000-8000-00000000e002');
select public.adjust_accessory_stock((select (v ->> 'id')::uuid from t where k = 'accessory'), (select demo from ctx), 'RECEIVE', 10, 'Test invoice');
insert into t select 'stock_before', jsonb_build_object('qty', (select quantity from public.accessory_branch_stock, ctx
  where accessory_id = (select (v ->> 'id')::uuid from t where k = 'accessory') and branch_id = ctx.demo));
insert into t select 'item', public.add_booking_accessory((select (v ->> 'id')::uuid from t where k = 'booking'),
  (select (v ->> 'id')::uuid from t where k = 'accessory'), 2);
select public.update_booking_accessory_fitment((select (v ->> 'id')::uuid from t where k = 'item'), 1, 'ALLOCATE');
select pg_temp.expect((select (r ->> 'reserved')::int >= 2 from jsonb_array_elements(public.get_accessory_stock_page(
  (select demo from ctx), (select v ->> 'part_number' from t where k = 'accessory')) -> 'rows') r limit 1), 'reserving holds stock for the booking');
select public.update_booking_accessory_fitment((select (v ->> 'id')::uuid from t where k = 'item'), 2, 'FIT');
select pg_temp.expect((select quantity = (select (v ->> 'qty')::int - 2 from t where k = 'stock_before')
  from public.accessory_branch_stock, ctx where accessory_id = (select (v ->> 'id')::uuid from t where k = 'accessory') and branch_id = ctx.demo),
  'fitting uses the stock');
select public.update_booking_accessory_fitment((select (v ->> 'id')::uuid from t where k = 'item'), 3, 'CANCEL', 'Customer changed mind');
select pg_temp.expect((select quantity = (select (v ->> 'qty')::int from t where k = 'stock_before')
  from public.accessory_branch_stock, ctx where accessory_id = (select (v ->> 'id')::uuid from t where k = 'accessory') and branch_id = ctx.demo),
  'removing a fitted accessory returns it to stock');
select pg_temp.expect_error(format('select public.adjust_accessory_stock(%L, %L, %L, -100000, %L)',
  (select v ->> 'id' from t where k = 'accessory'), (select demo from ctx), 'ADJUST', 'Stock count'),
  'ACCESSORY_QUANTITY_INVALID', 'stock adjustments are bounded');

-- ------------------------------------------------------------------ ageing, performance, log, reports
select pg_temp.expect((public.get_stock_unit_page('', 1, 25, 'UNSOLD', null, 'ALL', 'age:desc') ->> 'total')::int
  = (public.get_stock_ageing_summary(null) ->> 'unsold_units')::int, 'ageing list and summary agree on unsold cars');
select pg_temp.expect((public.get_stock_unit_page('', 1, 25, 'IN_STOCK') ->> 'total')::int
  < (public.get_stock_unit_page('', 1, 25, 'ALL') ->> 'total')::int, 'In stock leaves out delivered cars');
select pg_temp.expect_error(format('select public.get_inventory_work_performance(current_date - 30, current_date, %L)',
  (select mgr from ctx)), 'INVENTORY_LEAD_REQUIRED', 'an executive sees only their own performance');
select pg_temp.expect_error('select public.get_inventory_activity_log()', 'INVENTORY_LEAD_REQUIRED',
  'the activity log is for the manager only');
select pg_temp.act_as((select mgr from ctx), '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect(jsonb_array_length(public.get_inventory_work_performance(current_date - 30, current_date) -> 'people') >= 2,
  'the manager sees every inventory person');
select pg_temp.expect((public.get_inventory_activity_log() ->> 'total')::int > 0, 'the manager sees the activity log');
insert into t select 'alloc', public.get_stock_allocation_page('', 1, 25, 'ALL', null, 'allocated:desc', null, null);
select pg_temp.expect((select (v -> 'kpis' ->> 'held')::int + (v -> 'kpis' ->> 'ready')::int
    + (v -> 'kpis' ->> 'delivered')::int + (v -> 'kpis' ->> 'undone')::int = (v ->> 'total')::int from t where k = 'alloc'),
  'allocation stages add up to every allocation');
select pg_temp.expect((public.get_stock_allocation_page('', 1, 25, 'DELIVERED', null, 'allocated:desc', null, null) ->> 'total')::int
    = (select (v -> 'kpis' ->> 'delivered')::int from t where k = 'alloc')
  and not exists (select 1 from jsonb_array_elements(
    public.get_stock_allocation_page('', 1, 100, 'DELIVERED', null, 'allocated:desc', null, null) -> 'records') r
    where r ->> 'stage' <> 'DELIVERED' or r ->> 'stock_status' <> 'DELIVERED'),
  'the Delivered allocation filter lists only handed-over cars');
reset role;

-- ------------------------------------------------------------------ delivery moves the car
insert into t select 'dlv', jsonb_build_object('delivery', delivery_row.id, 'unit', stock_row.id, 'booking', booking_row.id)
from public.delivery_cases delivery_row
join public.bookings booking_row on booking_row.id = delivery_row.booking_id
join public.stock_allocations allocation_row on allocation_row.booking_id = booking_row.id and allocation_row.status = 'ALLOCATED'
join public.stock_units stock_row on stock_row.id = allocation_row.stock_unit_id, ctx
where delivery_row.organization_id = ctx.org and delivery_row.status = 'CHECKLIST_PENDING'
  and stock_row.status = 'ALLOCATED' and booking_row.status = 'ALLOCATED'
limit 1;
update public.delivery_cases set status = 'READY' where id = (select (v ->> 'delivery')::uuid from t where k = 'dlv');
select pg_temp.expect((select status from public.stock_units where id = (select (v ->> 'unit')::uuid from t where k = 'dlv')) = 'READY_FOR_DELIVERY'
  and (select status from public.bookings where id = (select (v ->> 'booking')::uuid from t where k = 'dlv')) = 'READY_FOR_DELIVERY',
  'delivery marked ready makes the car and booking ready for delivery');
update public.delivery_cases set status = 'CHECKLIST_PENDING' where id = (select (v ->> 'delivery')::uuid from t where k = 'dlv');
select pg_temp.expect((select status from public.stock_units where id = (select (v ->> 'unit')::uuid from t where k = 'dlv')) = 'ALLOCATED',
  'delivery moved back puts the car back to allocated');
update public.delivery_cases set status = 'DELIVERED' where id = (select (v ->> 'delivery')::uuid from t where k = 'dlv');
select pg_temp.expect((select status from public.stock_units where id = (select (v ->> 'unit')::uuid from t where k = 'dlv')) = 'DELIVERED'
  and (select status from public.bookings where id = (select (v ->> 'booking')::uuid from t where k = 'dlv')) = 'DELIVERED',
  'delivery marked done delivers the car and the booking');
select pg_temp.expect(not exists (select 1 from jsonb_array_elements(
    public.get_stock_unit_page('', 1, 100, 'IN_STOCK', null, 'ALL', 'received:desc') -> 'records') r
    where (r ->> 'id')::uuid = (select (v ->> 'unit')::uuid from t where k = 'dlv'))
  and (select count(*) from public.stock_movements where stock_unit_id = (select (v ->> 'unit')::uuid from t where k = 'dlv')
       and reason like 'Vehicle handed over by Delivery%') = 1,
  'the delivered car leaves In stock and the movement is logged');
select pg_temp.expect_error(format($s$update public.delivery_cases set status = 'READY' where id = %L$s$,
  (select delivery_row.id from public.delivery_cases delivery_row, ctx where delivery_row.organization_id = ctx.org
     and delivery_row.status = 'PLANNING' and not exists (select 1 from public.stock_allocations a
       where a.booking_id = delivery_row.booking_id and a.status = 'ALLOCATED') limit 1)),
  'DELIVERY_CAR_NOT_ALLOCATED', 'a delivery without an allocated car cannot be marked ready');

-- ------------------------------------------------------------------ round 2: views, prices, checks, counts
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-00000000e004'::uuid, profile_row.id, now(), now(), 'aal2'::auth.aal_level
from public.profiles profile_row where profile_row.email = 'client-admin@demo.go-digital.invalid';
insert into t select 'ca', to_jsonb(profile_row.id) from public.profiles profile_row
where profile_row.email = 'client-admin@demo.go-digital.invalid';
set local role authenticated;
select pg_temp.act_as((select mgr from ctx), '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect((public.get_inventory_model_summary() -> 'totals' ->> 'in_stock')::int
    = (public.get_stock_unit_page('', 1, 25, 'IN_STOCK') ->> 'total')::int,
  'By model totals match the In stock list');
select pg_temp.expect((public.get_inventory_work_log(current_date - 30, current_date) ? 'by_kind'),
  'the manager sees the work log with a per-kind breakdown');
-- release the drives on a fleet car, then it can retire (the fixture is picked as the owner)
reset role;
insert into t select 'fleet_car', to_jsonb(drive_row.stock_unit_id)
from public.test_drive_appointments drive_row
join public.test_drive_fleet_vehicles fleet_row on fleet_row.stock_unit_id = drive_row.stock_unit_id and fleet_row.retired_at is null, ctx
where drive_row.organization_id = ctx.org and drive_row.status = 'SCHEDULED'
  and fleet_row.branch_id = ctx.demo
  and not exists (select 1 from public.test_drive_appointments active_row
                  where active_row.stock_unit_id = drive_row.stock_unit_id and active_row.status = 'ACTIVE')
limit 1;
set local role authenticated;
select pg_temp.expect_error(format('select public.retire_fleet_vehicle(%L, %s, %L, false)',
    (select v #>> '{}' from t where k = 'fleet_car'),
    (select version from public.test_drive_fleet_vehicles where stock_unit_id = (select (v #>> '{}')::uuid from t where k = 'fleet_car')),
    'Leaving the fleet'),
  'FLEET_CAR_HAS_DRIVES', 'a fleet car with drives booked cannot retire');
insert into t select 'released', public.release_fleet_car_drives((select (v #>> '{}')::uuid from t where k = 'fleet_car'),
  'Car going for body repair');
select pg_temp.expect((select jsonb_array_length(v -> 'released') >= 1 from t where k = 'released')
  and jsonb_array_length(public.get_fleet_car_drives((select (v #>> '{}')::uuid from t where k = 'fleet_car'))) = 0,
  'releasing the drives sends them back to wait for a car');
select pg_temp.expect((public.retire_fleet_vehicle((select (v #>> '{}')::uuid from t where k = 'fleet_car'),
    (select version from public.test_drive_fleet_vehicles where stock_unit_id = (select (v #>> '{}')::uuid from t where k = 'fleet_car')),
    'Leaving the fleet', false)) is not null,
  'after releasing its drives the fleet car retires');
-- prices: cost is saved and shown to inventory, hidden from Sales
reset role;
insert into t select 'priced', to_jsonb(unit_row.id)
from public.stock_units unit_row, ctx
where unit_row.organization_id = ctx.org and unit_row.branch_id = ctx.demo and unit_row.status = 'AVAILABLE'
  and unit_row.stock_class = 'SALE' and unit_row.deleted_at is null limit 1;
set local role authenticated;
select public.set_stock_unit_details((select (v #>> '{}')::uuid from t where k = 'priced'),
  (select version from public.stock_units where id = (select (v #>> '{}')::uuid from t where k = 'priced')),
  1085000, 'Yard B · Bay 12', 'Key cabinet 34');
select pg_temp.expect((public.get_stock_unit_detail((select (v #>> '{}')::uuid from t where k = 'priced')) ->> 'purchase_cost')::numeric = 1085000
  and (public.get_stock_unit_detail((select (v #>> '{}')::uuid from t where k = 'priced')) ->> 'yard_location') = 'Yard B · Bay 12',
  'cost, yard and key are saved on the car');
-- arrival check: damage puts the car on hold
reset role;
select app_private.open_arrival_check((select (v #>> '{}')::uuid from t where k = 'priced'), ctx.org, ctx.demo, 'MANUAL') from ctx;
set local role authenticated;
select pg_temp.act_as((select exe from ctx), '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect((public.complete_arrival_check(
    (select id from public.stock_arrival_checks where stock_unit_id = (select (v #>> '{}')::uuid from t where k = 'priced') and status = 'PENDING'),
    1, '[{"label":"Body and paint","ok":false,"note":"Scratch on rear bumper"},{"label":"Keys (both sets)","ok":true}]') ->> 'car_status') = 'HOLD',
  'a damaged arrival check puts the car on hold');
-- stock count: found, extra and missing add up
select pg_temp.act_as((select mgr from ctx), '00000000-0000-4000-8000-00000000e001');
insert into t select 'count', public.start_stock_count((select demo from ctx));
select public.mark_stock_count_line((select (v ->> 'id')::uuid from t where k = 'count'),
  (public.get_stock_count((select demo from ctx)) -> 'count' -> 'lines' -> 0 ->> 'vin'), 'FOUND');
select public.mark_stock_count_line((select (v ->> 'id')::uuid from t where k = 'count'), 'ZZEXTRA0000000001', 'FOUND');
insert into t select 'count_summary', public.close_stock_count((select (v ->> 'id')::uuid from t where k = 'count'), 1);
select pg_temp.expect((select (v ->> 'found')::int = 1 and (v ->> 'extra')::int = 1
    and (v ->> 'missing')::int = (v ->> 'expected')::int - 1 from t where k = 'count_summary'),
  'a closed stock count reports found, extra and missing');
-- request a missing colour; the Client Admin approves and it exists
select pg_temp.act_as((select exe from ctx), '00000000-0000-4000-8000-00000000e002');
insert into t select 'colour_request', public.request_master_data('COLOUR', '{"name":"Test Cosmic Gold"}', 'Customer asked');
select pg_temp.expect((public.request_master_data('COLOUR', '{"name":"test cosmic gold"}') ->> 'already_requested')::boolean,
  'a second request for the same colour joins the first');
select pg_temp.expect_error(format('select public.decide_master_data_request(%L, 1, %L)',
    (select v ->> 'id' from t where k = 'colour_request'), 'APPROVE'),
  'MASTER_DATA_DECIDE_NOT_ALLOWED', 'an executive cannot approve master data');
select pg_temp.act_as((select (v #>> '{}')::uuid from t where k = 'ca'), '00000000-0000-4000-8000-00000000e004');
insert into t select 'colour_decided',
  public.decide_master_data_request((select (v ->> 'id')::uuid from t where k = 'colour_request'), 1, 'APPROVE');
select pg_temp.expect((select v ->> 'status' from t where k = 'colour_decided') = 'APPROVED'
  and exists (select 1 from public.vehicle_colours where name = 'Test Cosmic Gold'),
  'the Client Admin approves and the colour is added');
-- a dated inventory report for all my branches
select pg_temp.act_as((select exe from ctx), '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect((public.request_report_export('INVENTORY_REQUESTS', null, gen_random_uuid(), 'CSV', current_date - 7, current_date) ->> 'status') = 'QUEUED',
  'a branch-scoped person can request an inventory report for all their branches, with a period');
-- cost is hidden from a Sales Consultant
select pg_temp.act_as((select sc from ctx), '00000000-0000-4000-8000-00000000e003');
select pg_temp.expect_error('select public.get_stock_unit_page()', 'INVENTORY_VIEW_REQUIRED',
  'a Sales Consultant cannot open the stock list with costs');
reset role;
insert into public.report_exports (organization_id, report_key, requested_by, request_id, file_format)
select ctx.org, 'INVENTORY_STOCK_REGISTER', ctx.exe, gen_random_uuid(), 'CSV' from ctx;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.expect((select jsonb_array_length(public.get_report_export_payload(report_row.id) -> 'rows') > 0
    and not exists (select 1 from jsonb_array_elements(public.get_report_export_payload(report_row.id) -> 'rows') r
                    where r ->> 'branch' <> 'Bengaluru Demo Showroom')
  from public.report_exports report_row, ctx where report_row.requested_by = ctx.exe and report_row.report_key = 'INVENTORY_STOCK_REGISTER'
  order by report_row.created_at desc limit 1), 'stock register report has rows, only from the executive''s branch');

rollback;
\echo 'inventory flows: all passed'
