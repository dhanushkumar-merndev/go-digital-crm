-- Exchange desk, part 2 (owner plan 2026-12-16): cases follow the lead and the booking.
--
-- * A booking made for a lead whose old car is already being valued takes that case over.
-- * A booking marked "exchange required" with no case opens one (Requested, unassigned), with the
--   old car and expected price from the lead's requirements; the branch's Exchange desk is told.
-- * A cancelled booking cancels its open exchange; an old car already taken in stays for the
--   Exchange Manager to decide. A booking active again reopens the case where it stopped.
-- * A lead marked Lost (or removed) with no booking cancels its open exchange.

create or replace function app_private.open_exchange_case_for_booking(target_booking public.bookings, target_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.exchange_cases%rowtype;
  requirement public.lead_requirements%rowtype;
  vehicle_row public.customer_vehicles%rowtype;
  previous_status text;
begin
  -- Already on the booking.
  select * into case_row from public.exchange_cases
  where organization_id = target_booking.organization_id and booking_id = target_booking.id and deleted_at is null
  order by (status in ('CANCELLED', 'REJECTED')) , updated_at desc limit 1
  for update;
  if found then
    if case_row.status = 'CANCELLED' and case_row.close_reason = 'Booking cancelled' then
      select event_row.from_status into previous_status from public.exchange_case_events event_row
      where event_row.exchange_case_id = case_row.id and event_row.event = 'cancelled'
      order by event_row.created_at desc limit 1;
      previous_status := coalesce(previous_status, 'REQUESTED');
      update public.exchange_cases
      set status = previous_status, close_reason = null, closed_at = null, closed_by = null,
          version = version + 1, updated_at = now()
      where id = case_row.id returning * into case_row;
      perform app_private.log_exchange_event(case_row, 'reopened', 'CANCELLED', previous_status, target_reason);
    end if;
    return case_row.id;
  end if;

  -- Valued from the lead before the booking: the booking takes it over.
  if target_booking.lead_id is not null then
    select * into case_row from public.exchange_cases
    where organization_id = target_booking.organization_id and lead_id = target_booking.lead_id
      and booking_id is null and deleted_at is null
      and status not in ('CANCELLED', 'REJECTED', 'COMPLETED')
    order by updated_at desc limit 1
    for update;
    if found then
      update public.exchange_cases
      set booking_id = target_booking.id, version = version + 1, updated_at = now()
      where id = case_row.id returning * into case_row;
      perform app_private.log_exchange_event(case_row, 'booking_linked', case_row.status, case_row.status,
        'Booking ' || target_booking.booking_number || ' made');
      perform app_private.notify_exchange(case_row,
        array[case_row.assigned_user_id], 'booking_linked', 'Booked: ' || case_row.case_number,
        'The customer booked the new car (' || target_booking.booking_number || '). The old car is part of the deal.',
        'booked:' || target_booking.id);
      update public.bookings set exchange_required = true
      where id = target_booking.id and not coalesce(exchange_required, false);
      return case_row.id;
    end if;
  end if;

  if not coalesce(target_booking.exchange_required, false) then
    return null;
  end if;

  select * into requirement from public.lead_requirements
  where organization_id = target_booking.organization_id and lead_id = target_booking.lead_id;
  if requirement.exchange_vehicle_id is not null then
    select * into vehicle_row from public.customer_vehicles
    where id = requirement.exchange_vehicle_id and organization_id = target_booking.organization_id
      and customer_id = target_booking.customer_id;
  end if;
  if vehicle_row.id is null then
    select * into vehicle_row from public.customer_vehicles
    where organization_id = target_booking.organization_id and customer_id = target_booking.customer_id
    order by created_at desc limit 1;
  end if;
  perform app_private.ensure_exchange_defaults(target_booking.organization_id);
  insert into public.exchange_cases (organization_id, branch_id, booking_id, lead_id, customer_id, status,
    vehicle_id, fuel_type, ownership, odometer_km, transmission, customer_expected_value, priority,
    created_by, requested_by, last_activity_at)
  values (target_booking.organization_id, target_booking.branch_id, target_booking.id, target_booking.lead_id,
    target_booking.customer_id, 'REQUESTED', vehicle_row.id, vehicle_row.fuel_type, vehicle_row.ownership,
    vehicle_row.odometer_km,
    case when upper(vehicle_row.transmission) in ('MANUAL', 'AUTOMATIC', 'AMT', 'CVT', 'DCT', 'EV') then upper(vehicle_row.transmission) end,
    requirement.expected_exchange_value, 'NORMAL', auth.uid(), coalesce(target_booking.assigned_user_id, auth.uid()), now())
  returning * into case_row;
  perform app_private.ensure_exchange_inspection(case_row.id);
  perform app_private.ensure_exchange_papers(case_row.id);
  perform app_private.log_exchange_event(case_row, 'opened', null, 'REQUESTED', target_reason);
  perform app_private.notify_exchange(case_row,
    array(select app_private.exchange_desk_users(case_row.organization_id, case_row.branch_id)),
    'case_opened', 'Old car to value: ' || case_row.case_number,
    'Booking ' || target_booking.booking_number || ' includes an exchange'
      || coalesce(' (' || app_private.exchange_vehicle_label(case_row) || ')', '') || '. Take the case and book an inspection.',
    'opened');
  return case_row.id;
end;
$$;
revoke all on function app_private.open_exchange_case_for_booking(public.bookings, text) from public, anon, authenticated;

-- Close the open exchange of a booking or lead. An old car already taken in is not undone here.
create or replace function app_private.cancel_open_exchange_case(case_row public.exchange_cases, target_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if case_row.status not in ('DRAFT', 'REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED') then
    return;
  end if;
  update public.exchange_cases
  set status = 'CANCELLED', close_reason = target_reason, closed_at = now(), closed_by = auth.uid(),
      next_followup_at = null, version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_exchange_event(case_row, 'cancelled', case_row.status, 'CANCELLED', target_reason);
  perform app_private.notify_exchange(case_row,
    array(select app_private.exchange_desk_users(case_row.organization_id, case_row.branch_id, true))
      || case_row.assigned_user_id,
    'case_cancelled', 'Exchange cancelled: ' || case_row.case_number, target_reason,
    'cancelled:' || case_row.version);
end;
$$;
revoke all on function app_private.cancel_open_exchange_case(public.exchange_cases, text) from public, anon, authenticated;

create or replace function app_private.sync_exchange_case_from_booking()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  active_statuses text[] := array['CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED', 'READY_FOR_DELIVERY'];
  case_row public.exchange_cases%rowtype;
begin
  if new.deleted_at is not null or new.status = 'CANCELLED' then
    if tg_op = 'UPDATE' and (old.deleted_at is null and old.status <> 'CANCELLED') then
      for case_row in
        select * from public.exchange_cases
        where organization_id = new.organization_id and booking_id = new.id and deleted_at is null
        for update
      loop
        perform app_private.cancel_open_exchange_case(case_row, 'Booking cancelled');
      end loop;
    end if;
    return new;
  end if;
  if new.status = any(active_statuses)
     and (tg_op = 'INSERT' or old.status = 'CANCELLED' or old.deleted_at is not null
          or (coalesce(new.exchange_required, false) and not coalesce(old.exchange_required, false))) then
    perform app_private.open_exchange_case_for_booking(new,
      case when tg_op = 'INSERT' then 'Booking confirmed with an exchange'
           when old.status = 'CANCELLED' or old.deleted_at is not null then 'Booking active again'
           else 'Exchange added to the booking' end);
  end if;
  return new;
end;
$$;
revoke all on function app_private.sync_exchange_case_from_booking() from public, anon, authenticated;

drop trigger if exists bookings_sync_exchange_case on public.bookings;
create trigger bookings_sync_exchange_case
  after insert or update of status, deleted_at, exchange_required on public.bookings
  for each row execute function app_private.sync_exchange_case_from_booking();

-- A lead lost or removed before any booking: its open exchange is cancelled.
create or replace function app_private.sync_exchange_case_from_lead()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.exchange_cases%rowtype;
begin
  if not ((new.lifecycle_status = 'Lost' and old.lifecycle_status is distinct from 'Lost')
          or (new.deleted_at is not null and old.deleted_at is null)) then
    return new;
  end if;
  for case_row in
    select * from public.exchange_cases
    where organization_id = new.organization_id and lead_id = new.id and booking_id is null and deleted_at is null
    for update
  loop
    perform app_private.cancel_open_exchange_case(case_row,
      case when new.deleted_at is not null then 'Lead removed' else 'Lead lost' end);
  end loop;
  return new;
end;
$$;
revoke all on function app_private.sync_exchange_case_from_lead() from public, anon, authenticated;

drop trigger if exists leads_sync_exchange_case on public.leads;
create trigger leads_sync_exchange_case
  after update of lifecycle_status, deleted_at on public.leads
  for each row execute function app_private.sync_exchange_case_from_lead();

-- Old cases: the lead behind the booking.
update public.exchange_cases case_row
set lead_id = booking_row.lead_id
from public.bookings booking_row
where booking_row.id = case_row.booking_id and case_row.lead_id is null and booking_row.lead_id is not null;
set constraints all immediate;

-- Back-fill: active bookings with an exchange and no case.
do $$
declare
  booking_row public.bookings%rowtype;
begin
  for booking_row in
    select b.* from public.bookings b
    where b.deleted_at is null and coalesce(b.exchange_required, false)
      and b.status in ('CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED', 'READY_FOR_DELIVERY')
      and not exists (select 1 from public.exchange_cases c where c.booking_id = b.id and c.deleted_at is null)
  loop
    perform app_private.open_exchange_case_for_booking(booking_row, 'Booking confirmed with an exchange');
  end loop;
end;
$$;
