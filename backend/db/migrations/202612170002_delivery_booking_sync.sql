-- Delivery desk, part 2 (owner plan 2026-12-16): every booking opens a delivery case.
--
-- * A confirmed booking opens a case (Waiting, unassigned) with the promised date from the
--   booking and the standard preparation and documents lists; the branch's Delivery desk is told.
-- * A car allocated to the booking moves the case to Preparing; the car taken back moves it to
--   Waiting.
-- * A cancelled booking cancels the case (and frees its bay); a delivered one stays.
-- * A booking that becomes active again reopens the same case.
-- * The car trigger follows the new statuses: Ready puts the car and booking at Ready for
--   delivery, Delivered hands them over, back from Ready returns them to Allocated.
-- * Old cases: the old five-line checklist is retired on open cases and the standard lists added;
--   Ready cases that are not actually ready go back to Preparing; future dates become bay slots;
--   active bookings without a case are back-filled.

create or replace function app_private.open_delivery_case_for_booking(target_booking public.bookings, target_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.delivery_cases%rowtype;
  start_status text := case when app_private.insurance_booking_car(target_booking.id) is null then 'WAITING' else 'PREPARING' end;
begin
  select * into case_row from public.delivery_cases
  where organization_id = target_booking.organization_id and booking_id = target_booking.id
  for update;
  if found then
    if case_row.status <> 'CANCELLED' or case_row.deleted_at is not null then
      return case_row.id;
    end if;
    update public.delivery_cases
    set status = start_status, close_reason = null, closed_at = null, closed_by = null,
        promised_date = coalesce(target_booking.expected_delivery_date, promised_date),
        version = version + 1, updated_at = now()
    where id = case_row.id
    returning * into case_row;
    perform app_private.log_delivery_event(case_row, 'reopened', 'CANCELLED', start_status, target_reason);
  else
    perform app_private.ensure_delivery_defaults(target_booking.organization_id);
    insert into public.delivery_cases (organization_id, branch_id, booking_id, customer_id, status, priority,
      due_at, promised_date, created_by, last_activity_at)
    values (target_booking.organization_id, target_booking.branch_id, target_booking.id,
      target_booking.customer_id, start_status, 'NORMAL',
      target_booking.expected_delivery_date::timestamptz, target_booking.expected_delivery_date,
      auth.uid(), now())
    returning * into case_row;
    perform app_private.log_delivery_event(case_row, 'opened', null, start_status, target_reason);
  end if;
  perform app_private.ensure_delivery_checklist(case_row.id);
  perform app_private.notify_delivery(case_row,
    array(select app_private.delivery_desk_users(case_row.organization_id, case_row.branch_id)),
    'case_opened', 'New delivery ' || target_booking.booking_number,
    'Booking ' || target_booking.booking_number || coalesce(' is promised for ' || to_char(target_booking.expected_delivery_date, 'DD Mon'), ' needs a delivery')
      || '. Take the case and plan the handover.',
    'opened:' || case_row.version);
  return case_row.id;
end;
$$;
revoke all on function app_private.open_delivery_case_for_booking(public.bookings, text) from public, anon, authenticated;

create or replace function app_private.close_delivery_case_for_booking(target_booking public.bookings, target_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.delivery_cases%rowtype;
begin
  select * into case_row from public.delivery_cases
  where organization_id = target_booking.organization_id and booking_id = target_booking.id
    and deleted_at is null
  for update;
  if not found or case_row.status in ('CANCELLED', 'DELIVERED') then
    return;
  end if;
  update public.delivery_slots
  set status = 'CANCELLED', closed_at = now(), closed_by = auth.uid(), close_reason = target_reason
  where delivery_case_id = case_row.id and status = 'BOOKED';
  update public.delivery_cases
  set status = 'CANCELLED', close_reason = target_reason, closed_at = now(), closed_by = auth.uid(),
      next_followup_at = null, scheduled_at = null, version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_delivery_event(case_row, 'cancelled', case_row.status, 'CANCELLED', target_reason);
  perform app_private.notify_delivery(case_row,
    array(select app_private.delivery_desk_users(case_row.organization_id, case_row.branch_id, true))
      || case_row.assigned_user_id,
    'case_cancelled', 'Delivery cancelled: ' || target_booking.booking_number, target_reason,
    'cancelled:' || case_row.version);
end;
$$;
revoke all on function app_private.close_delivery_case_for_booking(public.bookings, text) from public, anon, authenticated;

create or replace function app_private.sync_delivery_case_from_booking()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  active_statuses text[] := array['CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED', 'READY_FOR_DELIVERY'];
begin
  if new.deleted_at is not null or new.status = 'CANCELLED' then
    if tg_op = 'UPDATE' and (old.deleted_at is null and old.status <> 'CANCELLED') then
      perform app_private.close_delivery_case_for_booking(new, 'Booking cancelled');
    end if;
    return new;
  end if;
  if new.status = any(active_statuses)
     and (tg_op = 'INSERT' or old.status = 'CANCELLED' or old.deleted_at is not null) then
    perform app_private.open_delivery_case_for_booking(new,
      case when tg_op = 'INSERT' then 'Booking confirmed' else 'Booking active again' end);
  end if;
  if tg_op = 'UPDATE' and new.expected_delivery_date is distinct from old.expected_delivery_date then
    update public.delivery_cases set promised_date = new.expected_delivery_date
    where organization_id = new.organization_id and booking_id = new.id
      and status in ('WAITING', 'PREPARING', 'READY');
  end if;
  return new;
end;
$$;
revoke all on function app_private.sync_delivery_case_from_booking() from public, anon, authenticated;

drop trigger if exists bookings_sync_delivery_case on public.bookings;
create trigger bookings_sync_delivery_case
  after insert or update of status, deleted_at, expected_delivery_date on public.bookings
  for each row execute function app_private.sync_delivery_case_from_booking();

-- A car allocated to the booking: Waiting -> Preparing. Taken back: Preparing/Ready -> Waiting.
create or replace function app_private.sync_delivery_case_from_allocation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.delivery_cases%rowtype;
  allocated boolean := new.status = 'ALLOCATED';
  was_allocated boolean := tg_op = 'UPDATE' and old.status = 'ALLOCATED';
begin
  if new.booking_id is null or allocated = was_allocated then
    return new;
  end if;
  select * into case_row from public.delivery_cases
  where organization_id = new.organization_id and booking_id = new.booking_id and deleted_at is null
  for update;
  if not found then
    return new;
  end if;
  if allocated and case_row.status = 'WAITING' then
    update public.delivery_cases set status = 'PREPARING', version = version + 1, updated_at = now()
    where id = case_row.id;
    perform app_private.log_delivery_event(case_row, 'car_allocated', 'WAITING', 'PREPARING',
      'A car is allocated; prepare it for handover');
    perform app_private.notify_delivery(case_row,
      case when case_row.assigned_user_id is not null then array[case_row.assigned_user_id]
           else array(select app_private.delivery_desk_users(case_row.organization_id, case_row.branch_id)) end,
      'car_allocated', 'Car allocated for ' || coalesce((select booking_number from public.bookings where id = case_row.booking_id), 'a delivery'),
      'Start the PDI and get the car ready.', 'car:' || new.id);
  elsif not allocated and was_allocated and case_row.status in ('PREPARING', 'READY')
        and app_private.insurance_booking_car(new.booking_id) is null then
    update public.delivery_cases set status = 'WAITING', ready_at = null, version = version + 1, updated_at = now()
    where id = case_row.id;
    perform app_private.log_delivery_event(case_row, 'car_released', case_row.status, 'WAITING',
      'The allocated car was taken back by Inventory');
    perform app_private.notify_delivery(case_row, array[case_row.assigned_user_id], 'car_released',
      'Car taken back for ' || coalesce((select booking_number from public.bookings where id = case_row.booking_id), 'a delivery'),
      'Inventory took the allocated car back. The delivery waits for another car.', 'car_released:' || new.id);
  end if;
  return new;
end;
$$;
revoke all on function app_private.sync_delivery_case_from_allocation() from public, anon, authenticated;

drop trigger if exists stock_allocations_sync_delivery_case on public.stock_allocations;
create trigger stock_allocations_sync_delivery_case
  after insert or update of status on public.stock_allocations
  for each row execute function app_private.sync_delivery_case_from_allocation();

-- ------------------------------------------------------------------ car trigger on new statuses
do $$
declare
  definition text := pg_get_functiondef('app_private.sync_car_from_delivery()'::regprocedure);
  edits text[][] := array[
    array[$o$if new.status in ('READY', 'SCHEDULED') then$o$, $n$if new.status = 'READY' then$n$],
    array[$o$elsif new.status in ('PLANNING', 'CHECKLIST_PENDING') and old.status in ('READY', 'SCHEDULED') then$o$,
          $n$elsif new.status in ('WAITING', 'PREPARING') and old.status = 'READY' then$n$]
  ];
  edit text[];
begin
  foreach edit slice 1 in array edits loop
    if (char_length(definition) - char_length(replace(definition, edit[1], ''))) / char_length(edit[1]) <> 1 then
      raise exception 'sync_car_from_delivery anchor not found once: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  execute definition;
end;
$$;

-- ------------------------------------------------------------------ old cases
do $$
declare
  organization uuid;
begin
  for organization in
    select distinct organization_id from public.delivery_cases
    union select distinct organization_id from public.bookings where deleted_at is null
  loop
    perform app_private.ensure_delivery_defaults(organization);
  end loop;
end;
$$;

-- The old five-line checklist is replaced on cases still being worked.
update public.delivery_checklist_items item
set retired_at = now()
from public.delivery_cases case_row
where case_row.id = item.delivery_id and item.item_code is null and item.retired_at is null
  and case_row.status in ('WAITING', 'PREPARING', 'READY');

do $$
declare
  target uuid;
begin
  for target in select id from public.delivery_cases where deleted_at is null and status in ('WAITING', 'PREPARING', 'READY') loop
    perform app_private.ensure_delivery_checklist(target);
  end loop;
end;
$$;

-- Waiting/Preparing follow the car; Ready only when everything really is ready.
update public.delivery_cases case_row
set status = 'PREPARING'
where case_row.status = 'WAITING' and case_row.deleted_at is null
  and app_private.insurance_booking_car(case_row.booking_id) is not null;
update public.delivery_cases case_row
set status = case when app_private.insurance_booking_car(case_row.booking_id) is null then 'WAITING' else 'PREPARING' end,
    ready_at = null
where case_row.status in ('PREPARING', 'READY') and case_row.deleted_at is null
  and (app_private.insurance_booking_car(case_row.booking_id) is null
       or (case_row.status = 'READY' and not (app_private.delivery_readiness(case_row)->>'ready')::boolean));
update public.delivery_cases set ready_at = coalesce(ready_at, updated_at) where status = 'READY';

-- Future delivery dates on open cases become slots in the first free bay of the branch.
do $$
declare
  case_row public.delivery_cases%rowtype;
  bay uuid;
  minutes integer;
begin
  for case_row in
    select * from public.delivery_cases
    where deleted_at is null and status in ('WAITING', 'PREPARING', 'READY') and scheduled_at >= now()
    order by scheduled_at
  loop
    select slot_minutes into minutes from public.delivery_settings where organization_id = case_row.organization_id;
    for bay in
      select id from public.delivery_bays
      where organization_id = case_row.organization_id and branch_id = case_row.branch_id
        and deleted_at is null and active
      order by sort_order
    loop
      begin
        insert into public.delivery_slots (organization_id, branch_id, delivery_case_id, bay_id, starts_at, ends_at, note)
        values (case_row.organization_id, case_row.branch_id, case_row.id, bay, case_row.scheduled_at,
          case_row.scheduled_at + make_interval(mins => coalesce(minutes, 60)), 'Date set before the Delivery desk');
        exit;
      exception when exclusion_violation then
        continue;
      end;
    end loop;
  end loop;
end;
$$;
update public.delivery_cases case_row set scheduled_at = null
where case_row.deleted_at is null and case_row.status in ('WAITING', 'PREPARING', 'READY')
  and case_row.scheduled_at is not null
  and not exists (select 1 from public.delivery_slots slot where slot.delivery_case_id = case_row.id and slot.status = 'BOOKED');

-- Back-fill: active bookings with no case.
do $$
declare
  booking_row public.bookings%rowtype;
begin
  for booking_row in
    select b.* from public.bookings b
    where b.deleted_at is null
      and b.status in ('CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED', 'READY_FOR_DELIVERY')
      and not exists (select 1 from public.delivery_cases c where c.booking_id = b.id)
  loop
    perform app_private.open_delivery_case_for_booking(booking_row, 'Booking confirmed');
  end loop;
end;
$$;
