-- Inventory foundation (Step 1 of the Inventory rebuild; AGENTS.md §54.7 §8-15).
--
-- 1. Two kinds of physical stock: stock_units.stock_class = SALE (cars for customers) or
--    TEST_DRIVE (the demo fleet). test_drive_fleet_vehicles holds the fleet car's papers and
--    condition. The cars already used for test drives are moved into the fleet.
-- 2. stock_units.hold_reason: why a car is blocked from sale.
-- 3. inventory_requests + inventory_request_events: the one queue Inventory works from.
--    Kinds: BOOKING_CAR, TEST_DRIVE_CAR, REPLACE_CAR, RELEASE_CAR.
--    Status: PENDING -> IN_PROCESS -> DONE, or CANCELLED / FAILED.
--    A booking that needs a car opens a BOOKING_CAR request; allocating closes it; releasing a
--    car (other than during a replacement) opens a new one, so a booking is never forgotten.
--    The bookings waiting today are back-filled.
-- 4. Inventory executives may allocate and move stock (they process the requests); every
--    action stays audited with the actor.
-- Reads go through RLS (inventory.view + branch); writes only through the RPCs.

-- ------------------------------------------------------------------ 1-2. stock classes
alter table public.stock_units
  add column if not exists stock_class text not null default 'SALE',
  add column if not exists hold_reason text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'stock_units_stock_class_check') then
    alter table public.stock_units
      add constraint stock_units_stock_class_check check (stock_class in ('SALE', 'TEST_DRIVE'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'stock_units_hold_reason_length_check') then
    alter table public.stock_units
      add constraint stock_units_hold_reason_length_check
      check (hold_reason is null or char_length(hold_reason) between 1 and 300);
  end if;
end;
$$;

create index if not exists stock_units_class_status_idx
  on public.stock_units (organization_id, stock_class, status, branch_id)
  where deleted_at is null;

create table if not exists public.test_drive_fleet_vehicles (
  stock_unit_id uuid primary key references public.stock_units(id),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid not null references public.branches(id),
  registration_number text,
  registration_date date,
  insurance_policy_number text,
  insurance_expiry date,
  puc_expiry date,
  odometer_km integer not null default 0 check (odometer_km between 0 and 2000000),
  fuel_level text not null default 'FULL' check (fuel_level in ('FULL', 'THREE_QUARTER', 'HALF', 'QUARTER', 'RESERVE')),
  condition text not null default 'READY' check (condition in ('READY', 'NEEDS_CLEANING', 'DAMAGED', 'IN_SERVICE')),
  last_service_at date,
  next_service_date date,
  next_service_km integer check (next_service_km is null or next_service_km between 0 and 2000000),
  key_location text,
  notes text check (notes is null or char_length(notes) <= 1000),
  added_by uuid references public.profiles(id),
  retired_at timestamptz,
  retired_by uuid references public.profiles(id),
  retire_reason text,
  version integer not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (registration_number is null or char_length(registration_number) between 4 and 24)
);
create unique index if not exists test_drive_fleet_registration_idx
  on public.test_drive_fleet_vehicles (organization_id, upper(registration_number))
  where retired_at is null and registration_number is not null;
create index if not exists test_drive_fleet_branch_idx
  on public.test_drive_fleet_vehicles (organization_id, branch_id) where retired_at is null;
alter table public.test_drive_fleet_vehicles enable row level security;
revoke all on table public.test_drive_fleet_vehicles from anon, authenticated;
grant select on table public.test_drive_fleet_vehicles to authenticated;
drop policy if exists test_drive_fleet_read on public.test_drive_fleet_vehicles;
create policy test_drive_fleet_read on public.test_drive_fleet_vehicles for select to authenticated
  using (
    (app_private.has_permission(organization_id, 'inventory.view')
     or app_private.has_permission(organization_id, 'test_drive.view'))
    and app_private.can_access_branch(organization_id, branch_id)
  );

-- Cars already used for test drives become the fleet (not if sold or held for a booking).
with fleet_cars as (
  select unit_row.id, unit_row.organization_id, unit_row.branch_id,
    (select appointment_row.vehicle_registration
     from public.test_drive_appointments appointment_row
     where appointment_row.stock_unit_id = unit_row.id and appointment_row.vehicle_registration is not null
     order by appointment_row.scheduled_at desc limit 1) as registration
  from public.stock_units unit_row
  where unit_row.deleted_at is null
    and unit_row.status not in ('DELIVERED', 'ALLOCATED', 'READY_FOR_DELIVERY')
    and exists (select 1 from public.test_drive_appointments appointment_row
                where appointment_row.stock_unit_id = unit_row.id)
    and not exists (select 1 from public.stock_allocations allocation_row
                    where allocation_row.stock_unit_id = unit_row.id
                      and allocation_row.status in ('RESERVED', 'ALLOCATED', 'READY_FOR_DELIVERY'))
), moved as (
  update public.stock_units unit_row
  set stock_class = 'TEST_DRIVE'
  from fleet_cars
  where unit_row.id = fleet_cars.id and unit_row.stock_class <> 'TEST_DRIVE'
  returning unit_row.id
), ranked as (
  -- The same registration on two cars keeps it on the first; the other is left blank to fix.
  select fleet_cars.*, row_number() over (
    partition by fleet_cars.organization_id, upper(fleet_cars.registration) order by fleet_cars.id) as copy_no
  from fleet_cars
)
insert into public.test_drive_fleet_vehicles (stock_unit_id, organization_id, branch_id, registration_number,
  insurance_expiry, puc_expiry, odometer_km)
select ranked.id, ranked.organization_id, ranked.branch_id,
  case when ranked.copy_no = 1 then ranked.registration end,
  null, null,
  coalesce((select max(drive_row.end_odometer) from public.test_drives drive_row
            join public.test_drive_appointments appointment_row on appointment_row.id = drive_row.appointment_id
            where appointment_row.stock_unit_id = ranked.id), 0)
from ranked
on conflict (stock_unit_id) do nothing;

-- ------------------------------------------------------------------ 3. requests
create table if not exists public.inventory_requests (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid not null references public.branches(id),
  kind text not null check (kind in ('BOOKING_CAR', 'TEST_DRIVE_CAR', 'REPLACE_CAR', 'RELEASE_CAR')),
  status text not null default 'PENDING' check (status in ('PENDING', 'IN_PROCESS', 'DONE', 'CANCELLED', 'FAILED')),
  booking_id uuid references public.bookings(id),
  test_drive_appointment_id uuid references public.test_drive_appointments(id),
  stock_unit_id uuid references public.stock_units(id),
  requested_by uuid references public.profiles(id),
  claimed_by uuid references public.profiles(id),
  claimed_at timestamptz,
  due_at timestamptz,
  reason text check (reason is null or char_length(reason) <= 500),
  outcome_note text check (outcome_note is null or char_length(outcome_note) <= 500),
  closed_by uuid references public.profiles(id),
  closed_at timestamptz,
  version integer not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((kind = 'TEST_DRIVE_CAR') = (test_drive_appointment_id is not null)),
  check (kind = 'TEST_DRIVE_CAR' or booking_id is not null)
);
-- At most one open request of a kind per booking / appointment.
create unique index if not exists inventory_requests_open_booking_idx
  on public.inventory_requests (booking_id, kind)
  where status in ('PENDING', 'IN_PROCESS') and booking_id is not null;
create unique index if not exists inventory_requests_open_appointment_idx
  on public.inventory_requests (test_drive_appointment_id)
  where status in ('PENDING', 'IN_PROCESS') and test_drive_appointment_id is not null;
create index if not exists inventory_requests_queue_idx
  on public.inventory_requests (organization_id, kind, status, due_at);
create index if not exists inventory_requests_claimed_idx
  on public.inventory_requests (organization_id, claimed_by, status);

create table if not exists public.inventory_request_events (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id),
  request_id uuid not null references public.inventory_requests(id),
  event text not null,
  from_status text,
  to_status text,
  actor_id uuid references public.profiles(id),
  note text,
  created_at timestamptz not null default now()
);
create index if not exists inventory_request_events_request_idx
  on public.inventory_request_events (request_id, created_at);

alter table public.inventory_requests enable row level security;
alter table public.inventory_request_events enable row level security;
revoke all on table public.inventory_requests, public.inventory_request_events from anon, authenticated;
grant select on table public.inventory_requests, public.inventory_request_events to authenticated;
drop policy if exists inventory_requests_read on public.inventory_requests;
create policy inventory_requests_read on public.inventory_requests for select to authenticated
  using (app_private.has_permission(organization_id, 'inventory.view')
         and app_private.can_access_branch(organization_id, branch_id));
drop policy if exists inventory_request_events_read on public.inventory_request_events;
create policy inventory_request_events_read on public.inventory_request_events for select to authenticated
  using (exists (select 1 from public.inventory_requests request_row
                 where request_row.id = inventory_request_events.request_id));

-- Opens a request unless one of that kind is already open; returns its id.
create or replace function app_private.open_inventory_request(
  target_organization_id uuid, target_branch_id uuid, target_kind text,
  target_booking_id uuid, target_appointment_id uuid, target_stock_unit_id uuid,
  target_due_at timestamptz, target_reason text, target_actor uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_id uuid;
begin
  select id into request_id from public.inventory_requests
  where status in ('PENDING', 'IN_PROCESS') and kind = target_kind
    and ((target_booking_id is not null and booking_id = target_booking_id)
         or (target_appointment_id is not null and test_drive_appointment_id = target_appointment_id));
  if request_id is not null then
    return request_id;
  end if;
  insert into public.inventory_requests (organization_id, branch_id, kind, booking_id,
    test_drive_appointment_id, stock_unit_id, due_at, reason, requested_by)
  values (target_organization_id, target_branch_id, target_kind, target_booking_id,
    target_appointment_id, target_stock_unit_id, target_due_at, target_reason, target_actor)
  returning id into request_id;
  insert into public.inventory_request_events (organization_id, request_id, event, to_status, actor_id, note)
  values (target_organization_id, request_id, 'opened', 'PENDING', target_actor, target_reason);
  return request_id;
end;
$$;
revoke all on function app_private.open_inventory_request(uuid, uuid, text, uuid, uuid, uuid, timestamptz, text, uuid) from public, anon, authenticated;

-- Closes the open requests of the given kinds for a booking / appointment.
create or replace function app_private.close_inventory_requests(
  target_booking_id uuid, target_appointment_id uuid, target_kinds text[], target_status text,
  target_stock_unit_id uuid, target_note text, target_actor uuid
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  closed integer := 0;
  request_row public.inventory_requests%rowtype;
begin
  for request_row in
    select * from public.inventory_requests
    where status in ('PENDING', 'IN_PROCESS') and kind = any(target_kinds)
      and ((target_booking_id is not null and booking_id = target_booking_id)
           or (target_appointment_id is not null and test_drive_appointment_id = target_appointment_id))
    for update
  loop
    update public.inventory_requests
    set status = target_status, stock_unit_id = coalesce(target_stock_unit_id, stock_unit_id),
        outcome_note = target_note, closed_by = target_actor, closed_at = now(),
        version = version + 1, updated_at = now()
    where id = request_row.id;
    insert into public.inventory_request_events (organization_id, request_id, event, from_status, to_status, actor_id, note)
    values (request_row.organization_id, request_row.id, lower(target_status), request_row.status,
            target_status, target_actor, target_note);
    closed := closed + 1;
  end loop;
  return closed;
end;
$$;
revoke all on function app_private.close_inventory_requests(uuid, uuid, text[], text, uuid, text, uuid) from public, anon, authenticated;

-- A new booking that needs a car opens a BOOKING_CAR request.
create or replace function app_private.open_booking_car_request()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.deleted_at is null and new.status in ('CONFIRMED', 'AWAITING_ALLOCATION') then
    perform app_private.open_inventory_request(new.organization_id, new.branch_id, 'BOOKING_CAR',
      new.id, null, null, new.expected_delivery_date::timestamptz, 'New booking', auth.uid());
  end if;
  return new;
end;
$$;
revoke all on function app_private.open_booking_car_request() from public, anon, authenticated;
drop trigger if exists bookings_open_inventory_request on public.bookings;
create trigger bookings_open_inventory_request
  after insert on public.bookings
  for each row execute function app_private.open_booking_car_request();

-- Allocation closes the booking's request; a release (not during a replacement) reopens one.
create or replace function app_private.sync_inventory_requests_from_allocation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  booking_record public.bookings%rowtype;
  replacing boolean := coalesce(current_setting('app.inventory_replacing', true), '') = 'on';
begin
  if new.booking_id is null then
    return new;
  end if;
  if new.status in ('RESERVED', 'ALLOCATED')
     and (tg_op = 'INSERT' or old.status is distinct from new.status) then
    perform app_private.close_inventory_requests(new.booking_id, null,
      array['BOOKING_CAR', 'REPLACE_CAR'], 'DONE', new.stock_unit_id,
      'Car allocated', coalesce(new.allocated_by, auth.uid()));
  elsif tg_op = 'UPDATE' and new.status = 'RELEASED' and old.status in ('RESERVED', 'ALLOCATED')
        and not replacing then
    select * into booking_record from public.bookings where id = new.booking_id;
    if found and booking_record.deleted_at is null
       and booking_record.status in ('CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED') then
      perform app_private.open_inventory_request(booking_record.organization_id, booking_record.branch_id,
        'BOOKING_CAR', booking_record.id, null, null, booking_record.expected_delivery_date::timestamptz,
        'Car released' || coalesce(': ' || nullif(btrim(new.release_reason), ''), ''),
        coalesce(new.released_by, auth.uid()));
    end if;
  end if;
  return new;
end;
$$;
revoke all on function app_private.sync_inventory_requests_from_allocation() from public, anon, authenticated;
drop trigger if exists stock_allocations_sync_inventory_requests on public.stock_allocations;
create trigger stock_allocations_sync_inventory_requests
  after insert or update of status on public.stock_allocations
  for each row execute function app_private.sync_inventory_requests_from_allocation();

-- Back-fill: every booking waiting for a car gets its request, dated from the booking.
insert into public.inventory_requests (organization_id, branch_id, kind, booking_id, due_at, reason,
  requested_by, created_at, updated_at)
select booking_row.organization_id, booking_row.branch_id, 'BOOKING_CAR', booking_row.id,
  booking_row.expected_delivery_date::timestamptz, 'Booking waiting for a car',
  booking_row.assigned_user_id, booking_row.created_at, booking_row.created_at
from public.bookings booking_row
where booking_row.deleted_at is null
  and booking_row.status in ('CONFIRMED', 'AWAITING_ALLOCATION')
  and not exists (select 1 from public.stock_allocations allocation_row
                  where allocation_row.booking_id = booking_row.id
                    and allocation_row.status in ('RESERVED', 'ALLOCATED', 'READY_FOR_DELIVERY', 'DELIVERED'))
  and not exists (select 1 from public.inventory_requests request_row
                  where request_row.booking_id = booking_row.id and request_row.kind = 'BOOKING_CAR'
                    and request_row.status in ('PENDING', 'IN_PROCESS'));
insert into public.inventory_request_events (organization_id, request_id, event, to_status, note, created_at)
select request_row.organization_id, request_row.id, 'opened', 'PENDING', request_row.reason, request_row.created_at
from public.inventory_requests request_row
where not exists (select 1 from public.inventory_request_events event_row where event_row.request_id = request_row.id);

-- ------------------------------------------------------------------ 4. permissions
-- Executives process requests, so they allocate and move stock too (the role preset is
-- system-owned, so this runs as the service role, as db-load.sh does).
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.role_permissions (role_id, permission_id)
select role_row.id, permission_row.id
from public.roles role_row
cross join public.permissions permission_row
where role_row.role_key = 'inventory_executive' and role_row.system_role
  and permission_row.permission_key in ('inventory.allocate', 'inventory.move')
on conflict do nothing;
select set_config('request.jwt.claims', '', true);

do $patch$
declare
  definition text := pg_get_functiondef('app_private.apply_default_inventory_role_permissions()'::regprocedure);
  old_text text := $o$      'inventory.update', 'document.upload', 'document.download'
    )$o$;
  new_text text := $n$      'inventory.update', 'inventory.allocate', 'inventory.move',
      'document.upload', 'document.download'
    )$n$;
begin
  if position($c$'inventory.allocate', 'inventory.move',
      'document.upload'$c$ in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'apply_default_inventory_role_permissions anchor not found: executive grants not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ sales-only views
-- The dashboard and "Pick a car" count sales stock only; fleet cars are never offered.
do $patch$
declare
  definition text;
begin
  definition := pg_get_functiondef('public.get_inventory_dashboard_insights(uuid)'::regprocedure);
  if position('unit_row.stock_class = ''SALE''' in definition) = 0 then
    if position($o$    where unit_row.organization_id = current_organization_id
      and unit_row.deleted_at is null
      and unit_row.status <> 'DELIVERED'$o$ in definition) = 0 then
      raise exception 'get_inventory_dashboard_insights anchor not found: sales-only rule not applied';
    end if;
    execute replace(definition, $o$    where unit_row.organization_id = current_organization_id
      and unit_row.deleted_at is null
      and unit_row.status <> 'DELIVERED'$o$, $n$    where unit_row.organization_id = current_organization_id
      and unit_row.deleted_at is null
      and unit_row.stock_class = 'SALE'
      and unit_row.status <> 'DELIVERED'$n$);
  end if;

  definition := pg_get_functiondef('public.get_booking_allocation_candidates(uuid)'::regprocedure);
  if position('unit_row.stock_class = ''SALE''' in definition) = 0 then
    if position($o$          and unit_row.status = 'AVAILABLE'
          and booking_record.variant_id is not null$o$ in definition) = 0 then
      raise exception 'get_booking_allocation_candidates anchor not found: sales-only rule not applied';
    end if;
    execute replace(definition, $o$          and unit_row.status = 'AVAILABLE'
          and booking_record.variant_id is not null$o$, $n$          and unit_row.status = 'AVAILABLE'
          and unit_row.stock_class = 'SALE'
          and booking_record.variant_id is not null$n$);
  end if;
end;
$patch$;
