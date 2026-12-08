-- The Delivery desk moves the allocated car and its booking along, so a handed-over car leaves
-- "In stock" by itself (owner decision 2026-12-08):
--   delivery READY or SCHEDULED  -> car READY_FOR_DELIVERY, booking READY_FOR_DELIVERY
--   delivery DELIVERED           -> car DELIVERED, booking DELIVERED
--   delivery back to PLANNING / CHECKLIST_PENDING (not yet delivered)
--                                -> car and booking back to ALLOCATED
-- A delivery can be marked ready, scheduled or delivered only when its booking has an allocated
-- car (DELIVERY_CAR_NOT_ALLOCATED). Inventory can still change the car's status by hand. Each
-- change writes a stock movement, a booking history row and an audit row in the actor's name.

create or replace function app_private.sync_car_from_delivery()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  stock_record public.stock_units%rowtype;
  booking_record public.bookings%rowtype;
  car_target text;
  booking_target text;
  previous_car text;
  actor uuid := auth.uid();
  note text;
begin
  if new.status is not distinct from old.status or new.booking_id is null then
    return new;
  end if;
  if new.status in ('READY', 'SCHEDULED') then
    car_target := 'READY_FOR_DELIVERY';
  elsif new.status = 'DELIVERED' then
    car_target := 'DELIVERED';
  elsif new.status in ('PLANNING', 'CHECKLIST_PENDING') and old.status in ('READY', 'SCHEDULED') then
    car_target := 'ALLOCATED';
  else
    return new;
  end if;

  select stock_row.* into stock_record
  from public.stock_allocations allocation_row
  join public.stock_units stock_row
    on stock_row.organization_id = allocation_row.organization_id
   and stock_row.id = allocation_row.stock_unit_id
  where allocation_row.organization_id = new.organization_id
    and allocation_row.booking_id = new.booking_id
    and allocation_row.status = 'ALLOCATED'
  order by allocation_row.allocated_at desc
  limit 1
  for update of stock_row;
  if not found then
    if car_target = 'ALLOCATED' then
      return new;
    end if;
    raise exception using errcode = '23514', message = 'DELIVERY_CAR_NOT_ALLOCATED';
  end if;

  note := case car_target
    when 'READY_FOR_DELIVERY' then 'Delivery marked ready'
    when 'DELIVERED' then 'Vehicle handed over by Delivery'
    else 'Delivery moved back to planning' end;

  -- The car: only forward from allocated, or back from ready; a delivered car stays delivered.
  previous_car := stock_record.status;
  if (car_target = 'READY_FOR_DELIVERY' and previous_car = 'ALLOCATED')
     or (car_target = 'DELIVERED' and previous_car in ('ALLOCATED', 'READY_FOR_DELIVERY'))
     or (car_target = 'ALLOCATED' and previous_car = 'READY_FOR_DELIVERY') then
    update public.stock_units
    set status = car_target, updated_by = coalesce(actor, updated_by), updated_at = now(),
        version = version + 1
    where id = stock_record.id;
    insert into public.stock_movements (
      organization_id, stock_unit_id, from_branch_id, to_branch_id, movement_type, reason, moved_by
    ) values (
      stock_record.organization_id, stock_record.id, stock_record.branch_id, stock_record.branch_id,
      'STATUS_CHANGE', note || ' (' || previous_car || ' to ' || car_target || ')', actor
    );
    insert into public.audit_logs (
      organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata
    ) values (
      stock_record.organization_id, actor, 'inventory.stock_status_changed', 'stock_unit',
      stock_record.id::text, stock_record.branch_id,
      jsonb_build_object('from_status', previous_car, 'to_status', car_target, 'reason', note,
        'source', 'delivery', 'delivery_id', new.id, 'vin', stock_record.vin)
    );
  end if;

  -- The booking follows the car.
  booking_target := car_target;
  select * into booking_record from public.bookings where id = new.booking_id for update;
  if found and (
       (booking_target = 'READY_FOR_DELIVERY' and booking_record.status = 'ALLOCATED')
    or (booking_target = 'DELIVERED' and booking_record.status in ('ALLOCATED', 'READY_FOR_DELIVERY'))
    or (booking_target = 'ALLOCATED' and booking_record.status = 'READY_FOR_DELIVERY')) then
    update public.bookings
    set status = booking_target, version = version + 1, updated_at = now()
    where id = booking_record.id;
    insert into public.booking_status_history (
      organization_id, booking_id, from_status, to_status, changed_by, reason
    ) values (
      booking_record.organization_id, booking_record.id, booking_record.status, booking_target,
      actor, note
    );
  end if;
  return new;
end;
$$;

revoke all on function app_private.sync_car_from_delivery() from public, anon, authenticated;

drop trigger if exists delivery_cases_sync_car on public.delivery_cases;
create trigger delivery_cases_sync_car
after update of status on public.delivery_cases
for each row execute function app_private.sync_car_from_delivery();

-- Deliveries already marked done whose car or booking never followed.
do $backfill$
declare
  item record;
begin
  for item in
    select delivery_row.id as delivery_id, stock_row.id as stock_id, stock_row.status as car_status,
      stock_row.organization_id, stock_row.branch_id, stock_row.vin,
      booking_row.id as booking_id, booking_row.status as booking_status
    from public.delivery_cases delivery_row
    join public.bookings booking_row on booking_row.id = delivery_row.booking_id
    join public.stock_allocations allocation_row
      on allocation_row.booking_id = booking_row.id and allocation_row.status = 'ALLOCATED'
    join public.stock_units stock_row on stock_row.id = allocation_row.stock_unit_id
    where delivery_row.status = 'DELIVERED' and delivery_row.deleted_at is null
      and (stock_row.status in ('ALLOCATED', 'READY_FOR_DELIVERY')
           or booking_row.status in ('ALLOCATED', 'READY_FOR_DELIVERY'))
  loop
    if item.car_status in ('ALLOCATED', 'READY_FOR_DELIVERY') then
      update public.stock_units set status = 'DELIVERED', updated_at = now(), version = version + 1
      where id = item.stock_id;
      insert into public.stock_movements (
        organization_id, stock_unit_id, from_branch_id, to_branch_id, movement_type, reason, moved_by
      ) values (
        item.organization_id, item.stock_id, item.branch_id, item.branch_id, 'STATUS_CHANGE',
        'Delivery already marked done (' || item.car_status || ' to DELIVERED)', null
      );
    end if;
    if item.booking_status in ('ALLOCATED', 'READY_FOR_DELIVERY') then
      update public.bookings set status = 'DELIVERED', version = version + 1, updated_at = now()
      where id = item.booking_id;
      insert into public.booking_status_history (
        organization_id, booking_id, from_status, to_status, changed_by, reason
      ) values (
        item.organization_id, item.booking_id, item.booking_status, 'DELIVERED', null,
        'Delivery already marked done'
      );
    end if;
  end loop;
end;
$backfill$;
