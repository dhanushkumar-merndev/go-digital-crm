-- A booking's status follows its car (AGENTS.md §54.7 §12): when Inventory allocates a car the
-- booking becomes ALLOCATED; when the car is released the booking goes back to
-- AWAITING_ALLOCATION. Before this, allocating changed nothing on the booking, so Sales and
-- Delivery kept seeing "Confirmed" until someone moved it by hand.
--
-- Written as a trigger on stock_allocations so every path (dashboard, vehicle sheet, scripts)
-- behaves the same. Each move is versioned and recorded in booking_status_history.
-- Also: waiting-for-a-car queries treat a RESERVED allocation as "has a car".

create or replace function app_private.sync_booking_status_from_allocation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  booking_record public.bookings%rowtype;
  unit_vin text;
begin
  if new.booking_id is null then
    return new;
  end if;
  select * into booking_record from public.bookings where id = new.booking_id for update;
  if not found then
    return new;
  end if;
  select vin into unit_vin from public.stock_units where id = new.stock_unit_id;

  if new.status = 'ALLOCATED'
     and (tg_op = 'INSERT' or old.status is distinct from 'ALLOCATED')
     and booking_record.status in ('CONFIRMED', 'AWAITING_ALLOCATION') then
    update public.bookings
    set status = 'ALLOCATED', version = version + 1, updated_at = now()
    where id = booking_record.id;
    insert into public.booking_status_history (organization_id, booking_id, from_status, to_status, changed_by, reason)
    values (booking_record.organization_id, booking_record.id, booking_record.status, 'ALLOCATED',
            coalesce(new.allocated_by, auth.uid()), 'Car allocated by Inventory: ' || coalesce(unit_vin, 'unit'));
  elsif tg_op = 'UPDATE'
     and new.status = 'RELEASED' and old.status in ('RESERVED', 'ALLOCATED')
     and booking_record.status = 'ALLOCATED'
     and not exists (
       select 1 from public.stock_allocations other_row
       where other_row.booking_id = booking_record.id and other_row.id <> new.id
         and other_row.status in ('RESERVED', 'ALLOCATED', 'READY_FOR_DELIVERY')
     ) then
    update public.bookings
    set status = 'AWAITING_ALLOCATION', version = version + 1, updated_at = now()
    where id = booking_record.id;
    insert into public.booking_status_history (organization_id, booking_id, from_status, to_status, changed_by, reason)
    values (booking_record.organization_id, booking_record.id, 'ALLOCATED', 'AWAITING_ALLOCATION',
            coalesce(new.released_by, auth.uid()),
            'Car released by Inventory' || coalesce(': ' || nullif(btrim(new.release_reason), ''), ''));
  end if;
  return new;
end;
$$;
revoke all on function app_private.sync_booking_status_from_allocation() from public, anon, authenticated;

drop trigger if exists stock_allocations_sync_booking_status on public.stock_allocations;
create trigger stock_allocations_sync_booking_status
  after insert or update of status on public.stock_allocations
  for each row execute function app_private.sync_booking_status_from_allocation();

-- Bookings that already have an allocated car but still read Confirmed / Awaiting.
with stale as (
  select booking_row.id, booking_row.organization_id, booking_row.status
  from public.bookings booking_row
  where booking_row.status in ('CONFIRMED', 'AWAITING_ALLOCATION')
    and booking_row.deleted_at is null
    and exists (
      select 1 from public.stock_allocations allocation_row
      where allocation_row.booking_id = booking_row.id and allocation_row.status = 'ALLOCATED'
    )
), moved as (
  update public.bookings booking_row
  set status = 'ALLOCATED', version = booking_row.version + 1, updated_at = now()
  from stale
  where booking_row.id = stale.id
  returning booking_row.id, booking_row.organization_id, stale.status as from_status
)
insert into public.booking_status_history (organization_id, booking_id, from_status, to_status, changed_by, reason)
select moved.organization_id, moved.id, moved.from_status, 'ALLOCATED', null,
  'Booking status caught up with its allocated car'
from moved;

-- "Waiting for a car" must not count bookings whose car is RESERVED for them.
do $patch$
declare
  definition text;
  old_text text := $o$          and allocation_row.status in ('ALLOCATED', 'READY_FOR_DELIVERY', 'DELIVERED')$o$;
  new_text text := $n$          and allocation_row.status in ('RESERVED', 'ALLOCATED', 'READY_FOR_DELIVERY', 'DELIVERED')$n$;
  target regprocedure;
begin
  foreach target in array array[
    'public.get_inventory_dashboard_insights(uuid)'::regprocedure,
    'public.get_inventory_dashboard()'::regprocedure
  ] loop
    definition := pg_get_functiondef(target);
    if position(new_text in definition) > 0 then
      continue;
    end if;
    if position(old_text in definition) = 0 then
      raise exception '% anchor not found: reserved allocation rule not applied', target;
    end if;
    execute replace(definition, old_text, new_text);
  end loop;
end;
$patch$;
