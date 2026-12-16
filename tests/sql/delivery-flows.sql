-- Delivery desk end-to-end flows against the local database, as the real demo users, inside one
-- transaction that is rolled back (nothing is kept). Needs the demo organization
-- "Go Digital Demo Motors (Test Only)".
--
--   npm run test:delivery:sql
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
create function pg_temp.act_as(user_id uuid, session_id uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', session_id)::text, true);
$$;
create function pg_temp.v(case_id uuid) returns bigint language sql as $$
  select version from public.delivery_cases where id = case_id;
$$;
create function pg_temp.status(case_id uuid) returns text language sql as $$
  select status from public.delivery_cases where id = case_id;
$$;
-- Every PDI point passed (a failed one rectified, with its note).
create function pg_temp.pdi_all_passed(case_id uuid) returns jsonb language sql as $$
  select jsonb_agg(case when point_row.status = 'FAILED'
                     then jsonb_build_object('id', point_row.id, 'status', 'RECTIFIED', 'defect_notes', 'Polished out')
                     else jsonb_build_object('id', point_row.id, 'status', 'PASSED') end)
  from public.pdi_checklist_items point_row
  join public.pdi_inspections pdi_row on pdi_row.id = point_row.inspection_id
  where pdi_row.delivery_id = case_id;
$$;
-- A slot start in the branch's time zone, days from today.
create function pg_temp.at(days integer, clock text) returns timestamptz language sql as $$
  select ((current_date + days)::timestamp + clock::time) at time zone 'Asia/Kolkata';
$$;

create temp table ctx as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.profiles where email = 'delivery-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'delivery-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'sales-consultant@demo.go-digital.invalid') as sc,
  (select id from public.profiles where email = 'finance-executive@demo.go-digital.invalid') as fin,
  (select id from public.profiles where email = 'delivery-manager@sapphire.demo.go-digital.invalid') as other,
  (select id from public.profiles where email = 'inventory-manager@demo.go-digital.invalid') as inv
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx where org is not null and demo is not null and mgr is not null
  and exe is not null and sc is not null and fin is not null and other is not null and inv is not null) = 1,
  'demo organization, branch and people exist');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-00000000d001'::uuid, mgr, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000d002'::uuid, exe, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000d003'::uuid, sc, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000d004'::uuid, fin, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000d006'::uuid, other, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000d007'::uuid, inv, now(), now(), 'aal2'::auth.aal_level from ctx;
select mgr as mgr, exe as exe, sc as sc, fin as fin, other as other, inv as inv, org as org, demo as demo from ctx \gset

-- ------------------------------------------------------------------ grants and data
select pg_temp.expect(bool_and(has_function_privilege('authenticated', p.oid, 'execute')),
  'the app can call every Delivery desk function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname in ('get_delivery_case_page', 'get_delivery_case_detail',
  'get_delivery_assignees', 'get_delivery_planner', 'get_delivery_settings', 'get_delivery_dashboard',
  'get_delivery_performance', 'get_booking_delivery', 'update_delivery_case_work', 'assign_delivery_cases',
  'save_delivery_pdi', 'set_delivery_checklist', 'set_delivery_ready', 'book_delivery_slot', 'cancel_delivery_slot',
  'mark_delivery_customer_informed', 'override_delivery_payment', 'complete_delivery_handover',
  'close_delivery_case', 'save_delivery_bay', 'save_delivery_settings');
select pg_temp.expect(not bool_or(has_function_privilege('anon', p.oid, 'execute')),
  'signed-out callers cannot call any Delivery function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and (p.proname like '%delivery%' or p.proname like '%pdi%');
select pg_temp.expect(not bool_or(has_function_privilege('authenticated', p.oid, 'execute')),
  'the old checklist and PDI functions are retired')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname in ('save_delivery_checklist', 'set_delivery_checklist_item',
  'get_or_create_pdi_inspection', 'save_pdi_inspection', 'update_pdi_item_result', 'complete_pdi_inspection');
select pg_temp.expect(not bool_or(has_table_privilege('authenticated', c.oid, 'INSERT')
    or has_table_privilege('authenticated', c.oid, 'UPDATE') or has_table_privilege('authenticated', c.oid, 'DELETE')),
  'the app cannot write the Delivery tables directly')
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
  and c.relname in ('delivery_bays', 'delivery_settings', 'delivery_slots', 'delivery_case_events');
select pg_temp.expect((select count(*) = 0 from public.delivery_cases
                       where status not in ('WAITING', 'PREPARING', 'READY', 'DELIVERED', 'CANCELLED')),
  'no case is left in an old status');
select pg_temp.expect((select count(*) = 0 from public.bookings b
                       where b.deleted_at is null and b.organization_id = :'org' and b.status <> 'CANCELLED'
                         and not exists (select 1 from public.delivery_cases c where c.booking_id = b.id)),
  'every live booking has a delivery case');

-- ------------------------------------------------------------------ every booking opens a case
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000d003');
insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, quotation_id,
  assigned_user_id, booking_number, status, booking_amount, total_value, finance_required, exchange_required,
  expected_delivery_date, variant_id, color)
select b.organization_id, b.branch_id, b.team_id, b.customer_id, b.lead_id, null, b.assigned_user_id,
  'BK-DLVTEST-1', 'CONFIRMED', 25000, 1400000, false, false, current_date + 5, b.variant_id, b.color
from public.bookings b, ctx
where b.assigned_user_id = ctx.sc and b.branch_id = ctx.demo and b.deleted_at is null and b.variant_id is not null
order by b.created_at desc limit 1;
select c.id as case_id, c.booking_id as booking_id from public.delivery_cases c join public.bookings b on b.id = c.booking_id
where b.booking_number = 'BK-DLVTEST-1' and b.organization_id = :'org' \gset
select pg_temp.expect((select status = 'WAITING' and assigned_user_id is null and promised_date = current_date + 5
                       from public.delivery_cases where id = :'case_id'),
  'a new booking opens a delivery case, Waiting, unassigned, promised for the expected date');
select pg_temp.expect((select count(*) >= 5 from public.delivery_checklist_items where delivery_id = :'case_id'),
  'the preparation and documents checklist is written');
select pg_temp.expect((public.get_booking_delivery(:'booking_id') -> 0 ->> 'status') = 'WAITING',
  'Sales sees the delivery and what it waits on');
select pg_temp.expect_error('select public.get_delivery_case_page()', 'DELIVERY_PERMISSION_REQUIRED',
  'Sales cannot open the Delivery desk');
select pg_temp.expect_error(format('select public.update_operational_case(%L, %L, 1, %L, %L, %L, gen_random_uuid())',
  'DELIVERY', :'case_id', 'CANCELLED', '{}', 'x'), 'USE_DELIVERY_DESK', 'the old operations desk is blocked for Delivery');
select pg_temp.act_as(:'fin', '00000000-0000-4000-8000-00000000d004');
select pg_temp.expect_error(format('select public.get_delivery_case_detail(%L)', :'case_id'),
  'DELIVERY_PERMISSION_REQUIRED', 'another desk cannot read Delivery cases');
select pg_temp.act_as(:'other', '00000000-0000-4000-8000-00000000d006');
select pg_temp.expect_error(format('select public.get_delivery_case_detail(%L)', :'case_id'),
  'DELIVERY_CASE_NOT_FOUND', 'another dealership cannot read the case');

-- ------------------------------------------------------------------ the executive takes it
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000d002');
select pg_temp.expect((public.get_delivery_case_page('UNASSIGNED', null, null, null, null, 'BK-DLVTEST-1') ->> 'total')::int = 1,
  'executive sees it in Not taken');
select pg_temp.expect((select bool_and(jsonb_typeof(value) = 'boolean')
    from jsonb_each(public.get_delivery_case_detail(:'case_id') -> 'permissions'))
  and (public.get_delivery_case_detail(:'case_id') #>> '{permissions,can_work}')::boolean is false
  and (public.get_delivery_case_detail(:'case_id') #>> '{permissions,can_take}')::boolean,
  'a case nobody has taken opens: every permission is true or false, never null');
select pg_temp.expect_error(format('select public.save_delivery_pdi(%L, %s, %L)', :'case_id',
  pg_temp.v(:'case_id'), 'START'), 'DELIVERY_CASE_NOT_YOURS', 'executive cannot work it before taking it');
select pg_temp.expect_error(format('select public.update_delivery_case_work(%L, %s, %L, null, %L)', :'case_id',
  pg_temp.v(:'case_id'), 'ASSIGN', :'exe'), 'DELIVERY_LEAD_REQUIRED', 'executive cannot assign');
select pg_temp.expect_error(format('select public.assign_delivery_cases(array[%L]::uuid[], %L)', :'case_id', :'exe'),
  'DELIVERY_LEAD_REQUIRED', 'executive cannot bulk-assign');
select pg_temp.expect_error(format('select public.update_delivery_case_work(%L, 99, %L)', :'case_id', 'TAKE'),
  'DELIVERY_CASE_VERSION_CONFLICT', 'a stale version is refused');
select pg_temp.expect((public.update_delivery_case_work(:'case_id', pg_temp.v(:'case_id'), 'TAKE') ->> 'assigned_user_id')::uuid = :'exe',
  'executive takes the case');
select pg_temp.expect((public.get_delivery_case_page('MINE', null, null, null, null, 'BK-DLVTEST-1') ->> 'total')::int = 1,
  'it is now in My cases');
select pg_temp.expect_error(format('select public.save_delivery_pdi(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'), 'START'),
  'DELIVERY_CAR_NOT_ALLOCATED', 'no PDI before a car is allocated');

-- ------------------------------------------------------------------ a car is allocated: Preparing
insert into public.stock_allocations (organization_id, branch_id, stock_unit_id, booking_id,
  allocation_method, status, allocated_at)
select b.organization_id, b.branch_id, u.id, b.id, 'MANUAL', 'ALLOCATED', now()
from public.bookings b
join lateral (select u.id from public.stock_units u
              where u.branch_id = b.branch_id and u.status = 'AVAILABLE' and u.deleted_at is null
                and u.chassis_number is not null and u.vin not like 'DEMTD%'
                and not exists (select 1 from public.stock_allocations a where a.stock_unit_id = u.id
                  and a.status in ('ACTIVE', 'PENDING', 'SUGGESTED', 'RESERVED', 'ALLOCATED', 'ON_HOLD'))
                and not exists (select 1 from public.test_drive_appointments t where t.stock_unit_id = u.id
                  and t.status in ('SCHEDULED', 'ACTIVE'))
              order by u.created_at limit 1) u on true
where b.id = :'booking_id';
select a.stock_unit_id as unit_id from public.stock_allocations a where a.booking_id = :'booking_id' \gset
-- What allocate_stock_unit does to the car itself.
update public.stock_units set status = 'ALLOCATED' where id = :'unit_id';
select pg_temp.expect(pg_temp.status(:'case_id') = 'PREPARING', 'allocating the car moves the case to Preparing');

-- Only the Delivery desk makes the car Ready or Delivered; the Inventory screen cannot skip it.
select pg_temp.act_as(:'inv', '00000000-0000-4000-8000-00000000d007');
select pg_temp.expect_error(format('select public.set_stock_unit_status(%L, %s, %L, %L, gen_random_uuid())', :'unit_id',
    (select version from public.stock_units where id = :'unit_id'), 'READY_FOR_DELIVERY', 'skipping the delivery desk'),
  'USE_DELIVERY_DESK', 'Inventory cannot mark the car ready for delivery by hand');
select pg_temp.expect_error(format('select public.set_stock_unit_status(%L, %s, %L, %L, gen_random_uuid())', :'unit_id',
    (select version from public.stock_units where id = :'unit_id'), 'DELIVERED', 'skipping the delivery desk'),
  'USE_DELIVERY_DESK', 'Inventory cannot mark the car delivered by hand');
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000d003');
select pg_temp.expect_error(format('select public.transition_booking_status(%L, %s, %L, %L, null, gen_random_uuid())',
    :'booking_id', (select version from public.bookings where id = :'booking_id'), 'READY_FOR_DELIVERY', 'skipping'),
  'DELIVERY_READY_STOCK_REQUIRED', 'Sales cannot mark the booking ready for delivery by hand');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000d002');

-- ------------------------------------------------------------------ PDI
select pg_temp.expect((public.save_delivery_pdi(:'case_id', pg_temp.v(:'case_id'), 'START') ->> 'status') = 'PREPARING',
  'executive starts the PDI');
select pg_temp.expect((select count(*) = 21 from public.pdi_checklist_items point_row
                       join public.pdi_inspections pdi_row on pdi_row.id = point_row.inspection_id
                       where pdi_row.delivery_id = :'case_id'), 'the 21-point PDI is written');
select pg_temp.expect_error(format('select public.save_delivery_pdi(%L, %s, %L, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'PASS', '[]', 'Ravi'), 'PDI_CHECKLIST_INCOMPLETE', 'PDI cannot pass with points unchecked');
select point_row.id as point_id from public.pdi_checklist_items point_row
join public.pdi_inspections pdi_row on pdi_row.id = point_row.inspection_id
where pdi_row.delivery_id = :'case_id' and point_row.item_name like 'Paint finish%' \gset
select pg_temp.expect_error(format('select public.save_delivery_pdi(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'SAVE', jsonb_build_array(jsonb_build_object('id', :'point_id', 'status', 'FAILED'))),
  'PDI_DEFECT_NOTE_REQUIRED', 'a defect needs a note');
select public.save_delivery_pdi(:'case_id', pg_temp.v(:'case_id'), 'SAVE',
  jsonb_build_array(jsonb_build_object('id', :'point_id', 'status', 'FAILED', 'defect_notes', 'Scuff on the rear bumper'))) is not null;
select pg_temp.expect((select status = 'DEFECTS_FOUND' from public.pdi_inspections where delivery_id = :'case_id'),
  'the defect is recorded');
select pg_temp.expect_error(format('select public.set_delivery_ready(%L, %s, true)', :'case_id', pg_temp.v(:'case_id')),
  'DELIVERY_NEEDS_INSURANCE', 'Ready is refused while another desk blocks (insurance first)');
select pg_temp.expect_error(format('select public.save_delivery_pdi(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'PASS', (select jsonb_agg(jsonb_build_object('id', point_row.id, 'status', 'PASSED'))
           from public.pdi_checklist_items point_row join public.pdi_inspections pdi_row on pdi_row.id = point_row.inspection_id
           where pdi_row.delivery_id = :'case_id' and point_row.status <> 'FAILED')),
  'PDI_UNRESOLVED_DEFECTS_REMAIN', 'PDI cannot pass with an open defect');
select pg_temp.expect_error(format('select public.save_delivery_pdi(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  'PASS', pg_temp.pdi_all_passed(:'case_id')), 'PDI_TECHNICIAN_REQUIRED', 'PDI names the technician');
select pg_temp.expect((public.save_delivery_pdi(:'case_id', pg_temp.v(:'case_id'), 'PASS', pg_temp.pdi_all_passed(:'case_id'),
  'Ravi Kumar (Workshop)') ->> 'id') is not null, 'defect rectified, PDI passed by the technician');
select pg_temp.expect((select status = 'PASSED' and technician_name = 'Ravi Kumar (Workshop)' and completed_by = :'exe'
                       from public.pdi_inspections where delivery_id = :'case_id'), 'the PDI is certified');
select pg_temp.expect_error(format('select public.save_delivery_pdi(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'), 'REOPEN'),
  'DELIVERY_LEAD_REQUIRED', 'only the manager reopens a passed PDI');

-- ------------------------------------------------------------------ preparation and papers
select pg_temp.expect((public.set_delivery_checklist(:'case_id', pg_temp.v(:'case_id'),
    (select jsonb_agg(jsonb_build_object('id', item_row.id, 'state', 'DONE'))
     from public.delivery_checklist_items item_row where item_row.delivery_id = :'case_id' and item_row.retired_at is null
       and not item_row.optional))
  ->> 'id') is not null, 'the required preparation and documents ticked');
select pg_temp.expect((select bool_and(completed) filter (where not optional)
                          and bool_and(not completed and not not_applicable) filter (where optional)
                       from public.delivery_checklist_items where delivery_id = :'case_id' and retired_at is null),
  'every required line is done; the optional ones are left open');
select pg_temp.expect((select bool_and((line ->> 'ok')::boolean)
                       from public.delivery_cases c,
                            jsonb_array_elements(app_private.delivery_readiness(c) -> 'lines') line
                       where c.id = :'case_id' and line ->> 'key' in ('PREPARATION', 'DOCUMENTS')),
  'open optional lines do not hold the car back');

-- ------------------------------------------------------------------ the gates
update public.insurance_cases set status = 'POLICY_ISSUED', policy_number = 'QA-DLV-POL-1', policy_start = current_date,
  issued_at = now() where booking_id = :'booking_id';
select pg_temp.expect_error(format('select public.set_delivery_ready(%L, %s, true)', :'case_id', pg_temp.v(:'case_id')),
  'DELIVERY_NEEDS_REGISTRATION', 'insured, but Ready still needs a number or a temporary registration');
update public.rto_cases set status = 'TEMPORARY', tr_number = 'QA-TR-DLV-1', tr_valid_until = current_date + 30
where booking_id = :'booking_id';
select pg_temp.expect_error(format('select public.set_delivery_ready(%L, %s, true)', :'case_id', pg_temp.v(:'case_id')),
  'DELIVERY_NEEDS_PAYMENT', 'registered, but Ready is refused while money is due');
select pg_temp.expect_error(format('select public.override_delivery_payment(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  'Customer pays on delivery'), 'DELIVERY_LEAD_REQUIRED', 'executive cannot let the car go unpaid');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000d001');
select pg_temp.expect_error(format('select public.override_delivery_payment(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  'ok'), 'DELIVERY_REASON_REQUIRED', 'an override needs a reason');
select pg_temp.expect((public.override_delivery_payment(:'case_id', pg_temp.v(:'case_id'),
  'Corporate order, company pays on invoice') ->> 'id') is not null, 'the manager lets it through with a reason');
select pg_temp.expect((public.get_delivery_case_detail(:'case_id') -> 'payment' ->> 'overridden')::boolean,
  'the case shows the payment as allowed by the manager');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000d002');
select pg_temp.expect((public.set_delivery_ready(:'case_id', pg_temp.v(:'case_id'), true) ->> 'status') = 'READY',
  'every line is green: the executive marks it Ready');
select pg_temp.expect((select status = 'READY_FOR_DELIVERY' from public.stock_units where id = :'unit_id'),
  'the car is ready for delivery in Inventory');

-- ------------------------------------------------------------------ the slot
select b.id as bay1 from public.delivery_bays b where b.branch_id = :'demo' and b.active order by b.sort_order, b.name limit 1 \gset
select pg_temp.expect_error(format('select public.book_delivery_slot(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  :'bay1', pg_temp.at(-1, '11:00')), 'DELIVERY_SLOT_IN_PAST', 'a slot cannot be in the past');
select pg_temp.expect_error(format('select public.book_delivery_slot(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  :'bay1', pg_temp.at(2, '20:00')), 'DELIVERY_SLOT_OUTSIDE_HOURS', 'a slot must be within delivery hours');
select pg_temp.expect_error(format('select public.book_delivery_slot(%L, %s, %L, %L)', :'case_id', pg_temp.v(:'case_id'),
  :'bay1', pg_temp.at(90, '11:00')), 'DELIVERY_SLOT_TOO_FAR', 'a slot cannot be months ahead');
select pg_temp.expect((public.book_delivery_slot(:'case_id', pg_temp.v(:'case_id'), :'bay1', pg_temp.at(2, '09:30'))
  ->> 'id') is not null, 'executive books bay 1, two days out, 09:30');
select c.id as other_case from public.delivery_cases c
where c.branch_id = :'demo' and c.status in ('PREPARING', 'READY') and c.id <> :'case_id'
  and not exists (select 1 from public.delivery_slots s where s.delivery_case_id = c.id and s.status = 'BOOKED')
order by c.created_at limit 1 \gset
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000d001');
select pg_temp.expect_error(format('select public.book_delivery_slot(%L, %s, %L, %L)', :'other_case', pg_temp.v(:'other_case'),
  :'bay1', pg_temp.at(2, '09:30')), 'DELIVERY_SLOT_TAKEN', 'two cars cannot share a bay at the same time');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000d002');
select pg_temp.expect((public.book_delivery_slot(:'case_id', pg_temp.v(:'case_id'), :'bay1', pg_temp.at(2, '10:30'),
  'Customer asked for later') ->> 'id') is not null, 'the slot is moved an hour later');
select pg_temp.expect((select reschedule_count = 1 from public.delivery_cases where id = :'case_id')
    and (select count(*) = 1 from public.delivery_slots where delivery_case_id = :'case_id' and status = 'BOOKED')
    and (select count(*) = 1 from public.delivery_slots where delivery_case_id = :'case_id' and status = 'MOVED'),
  'moving keeps the old slot as history and counts the reschedule');
select pg_temp.expect((public.mark_delivery_customer_informed(:'case_id', pg_temp.v(:'case_id'), 'WHATSAPP',
  'Sent the time and the bay') ->> 'id') is not null, 'the customer is told (recorded by hand)');
select pg_temp.expect(exists (select 1 from jsonb_array_elements(public.get_delivery_planner(:'demo', current_date + 2, 1) -> 'slots') s
                              where (s ->> 'case_id')::uuid = :'case_id' and (s ->> 'customer_informed')::boolean),
  'the planner shows the slot, customer told');

-- ------------------------------------------------------------------ handover
insert into public.object_files (organization_id, branch_id, resource_type, resource_id, bucket, object_key,
  mime_type, size_bytes, checksum, uploaded_by)
values (:'org', :'demo', 'delivery_case', :'case_id', 'gdm-dev', 'qa-delivery/photo.png', 'image/png', 68, 'qa', :'exe'),
       (:'org', :'demo', 'delivery_case', :'case_id', 'gdm-dev', 'qa-delivery/signature.png', 'image/png', 68, 'qa', :'exe');
select id as photo_id from public.object_files where object_key = 'qa-delivery/photo.png' and resource_id = :'case_id' \gset
select id as sign_id from public.object_files where object_key = 'qa-delivery/signature.png' and resource_id = :'case_id' \gset
create temp table handover as select jsonb_build_object(
  'odometer_km', 14, 'fuel_level', 'HALF', 'keys_handed', 2, 'walkaround_done', true, 'app_setup_done', true,
  'received_by_name', 'Test customer', 'handed_documents', jsonb_build_array('INVOICE', 'INSURANCE_POLICY', 'RC_OR_TR'),
  'photo_file_ids', jsonb_build_array(:'photo_id'), 'signature_file_id', :'sign_id') as h;
select pg_temp.expect_error(format('select public.complete_delivery_handover(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  (select h || '{"walkaround_done": false}' from handover)), 'DELIVERY_WALKAROUND_REQUIRED', 'the walk-around is required');
select pg_temp.expect_error(format('select public.complete_delivery_handover(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  (select h || '{"handed_documents": ["INVOICE"]}' from handover)), 'DELIVERY_DOCUMENTS_NOT_HANDED',
  'invoice, policy and RC/TR must be handed over');
select pg_temp.expect_error(format('select public.complete_delivery_handover(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  (select h || '{"photo_file_ids": []}' from handover)), 'DELIVERY_PHOTO_REQUIRED', 'a delivery photo is required');
select pg_temp.expect_error(format('select public.complete_delivery_handover(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  (select h - 'signature_file_id' from handover)), 'DELIVERY_SIGNATURE_REQUIRED', 'the customer''s signature is required');
select pg_temp.expect((public.complete_delivery_handover(:'case_id', pg_temp.v(:'case_id'), (select h from handover))
  ->> 'status') = 'DELIVERED', 'the car is handed over');
select pg_temp.expect((select gate_pass_number like 'GP-%' and delivered_by = :'exe' and keys_handed = 2
                       from public.delivery_cases where id = :'case_id'), 'a gate pass is issued and the handover kept');
select pg_temp.expect((select status = 'DELIVERED' from public.stock_units where id = :'unit_id')
    and (select status = 'DELIVERED' from public.bookings where id = :'booking_id'),
  'the car and the booking are Delivered');
select pg_temp.expect((select count(*) = 1 from public.delivery_slots where delivery_case_id = :'case_id' and status = 'USED'),
  'the slot is marked used');
select pg_temp.expect(jsonb_typeof(public.get_delivery_case_detail(:'case_id') -> 'readiness') = 'object',
  'a delivered case still opens with its readiness');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'sc' and event_type like 'delivery.%'),
  'the Sales Consultant is told');
select pg_temp.expect_error(format('select public.update_delivery_case_work(%L, %s, %L)', :'case_id', pg_temp.v(:'case_id'),
  'RELEASE'), 'DELIVERY_CASE_DELIVERED', 'a delivered case is closed for work');
select pg_temp.expect((public.update_delivery_case_work(:'case_id', pg_temp.v(:'case_id'), 'NOTE', 'Customer happy, first service told')
  ->> 'id') is not null, 'a remark can still be added after delivery');
select pg_temp.act_as(:'sc', '00000000-0000-4000-8000-00000000d003');
select pg_temp.expect((public.get_booking_delivery(:'booking_id') -> 0 ->> 'gate_pass_number') like 'GP-%',
  'Sales sees the gate pass');

-- ------------------------------------------------------------------ booking cancelled and back
insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, quotation_id,
  assigned_user_id, booking_number, status, booking_amount, total_value, finance_required, exchange_required,
  expected_delivery_date, variant_id, color)
select b.organization_id, b.branch_id, b.team_id, b.customer_id, b.lead_id, null, b.assigned_user_id,
  'BK-DLVTEST-2', 'CONFIRMED', 25000, 1200000, false, false, current_date + 9, b.variant_id, b.color
from public.bookings b where b.id = :'booking_id';
select c.id as case2, c.booking_id as booking2 from public.delivery_cases c join public.bookings b on b.id = c.booking_id
where b.booking_number = 'BK-DLVTEST-2' and b.organization_id = :'org' \gset
update public.bookings set status = 'CANCELLED' where id = :'booking2';
select pg_temp.expect(pg_temp.status(:'case2') = 'CANCELLED', 'cancelling the booking cancels its delivery');
update public.bookings set status = 'CONFIRMED' where id = :'booking2';
select pg_temp.expect(pg_temp.status(:'case2') = 'WAITING', 'a booking taken back reopens the same case');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000d002');
select pg_temp.expect_error(format('select public.close_delivery_case(%L, %s, %L)', :'case2', pg_temp.v(:'case2'), 'x'),
  'DELIVERY_REASON_REQUIRED', 'cancelling needs a reason');

-- ------------------------------------------------------------------ bays and settings
select pg_temp.expect_error(format('select public.save_delivery_bay(null, null, %L)',
  jsonb_build_object('branch_id', :'demo', 'name', 'QA bay', 'active', true, 'sort_order', 9)),
  'DELIVERY_LEAD_REQUIRED', 'executive cannot add a bay');
select pg_temp.expect_error(format('select public.save_delivery_settings(%s, %L)',
  (select version from public.delivery_settings where organization_id = :'org'),
  '{"slot_minutes": 30, "day_start": "09:00", "day_end": "18:00", "days_ahead": 30}'),
  'DELIVERY_LEAD_REQUIRED', 'executive cannot change delivery hours');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000d001');
select pg_temp.expect(public.save_delivery_bay(null, null,
  jsonb_build_object('branch_id', :'demo', 'name', 'QA celebration bay', 'active', true, 'sort_order', 9)) is not null,
  'the manager adds a bay');
select pg_temp.expect_error(format('select public.save_delivery_bay(null, null, %L)',
  jsonb_build_object('branch_id', :'demo', 'name', 'QA celebration bay', 'active', true, 'sort_order', 10)),
  'DELIVERY_BAY_EXISTS', 'two bays cannot share a name');

-- ------------------------------------------------------------------ reads, people and reports
select pg_temp.expect((public.get_delivery_dashboard() -> 'kpis') is not null, 'the dashboard reads');
select pg_temp.expect(jsonb_array_length(public.get_delivery_performance() -> 'people') >= 2,
  'the manager sees each person');
select pg_temp.expect((public.request_report_export('DELIVERY_OVERRIDES', null, gen_random_uuid(), 'CSV') ->> 'status') = 'QUEUED',
  'the manager can export payment overrides');
select pg_temp.expect(bool_and(jsonb_typeof(app_private.delivery_report_rows(jsonb_populate_record(null::public.report_exports,
    jsonb_build_object('id', gen_random_uuid(), 'organization_id', :'org', 'requested_by', :'mgr', 'report_key', k,
      'period_from', current_date - 60, 'period_to', current_date)))) = 'array'), 'every Delivery report builds')
from unnest(array['DELIVERY_REGISTER', 'DELIVERY_PENDING', 'DELIVERY_DELAYED', 'DELIVERY_BAYS', 'DELIVERY_OVERRIDES',
  'DELIVERY_FEEDBACK']) k;
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000d002');
select pg_temp.expect(coalesce(jsonb_typeof(public.get_delivery_performance() -> 'people'), 'null') <> 'array'
    or jsonb_array_length(public.get_delivery_performance() -> 'people') = 0,
  'the executive sees only their own numbers');
select pg_temp.expect(((public.get_delivery_performance() -> 'kpis' ->> 'delivered')::int) >= 1,
  'the executive''s delivery counts');
select pg_temp.expect((public.request_report_export('DELIVERY_REGISTER', null, gen_random_uuid(), 'CSV') ->> 'status') = 'QUEUED',
  'the executive can export the delivery register');
select pg_temp.expect_error('select public.request_report_export(''DELIVERY_OVERRIDES'', null, gen_random_uuid(), ''CSV'')',
  'REPORT_EXPORT_PERMISSION_REQUIRED', 'only the manager exports payment overrides');
select pg_temp.expect((public.get_delivery_feedback_workspace_page('ALL') ->> 'total')::int >= 1,
  'the executive has the Feedback page for their deliveries');

-- ------------------------------------------------------------------ audit trail
select pg_temp.expect((select count(distinct action) >= 8 from public.audit_logs
  where resource_type = 'delivery_case' and resource_id = :'case_id'), 'every step is in the audit trail');
select pg_temp.expect((select count(*) >= 10 from public.delivery_case_events where delivery_case_id = :'case_id'),
  'the case timeline has every step');

rollback;
