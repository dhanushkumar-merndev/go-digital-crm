-- Inventory dashboard (AGENTS.md §54.7 §9): what an inventory manager acts on each morning.
--
-- get_inventory_dashboard_insights(target_branch_id) returns, inside the caller's branches:
--   waiting   bookings that still need a car, soonest delivery first, each with how many
--             matching cars are free in its branch, free in another branch, or on the way
--   at_risk   counts of waiting bookings due within 7 days or already past their date
--   shortages variants with more bookings waiting than free + incoming cars
--   ageing    unsold cars (AVAILABLE, HOLD) by age band with their ex-showroom value, and
--             the oldest cars to push to sales
--   pipeline  incoming, in transit (with the last move) and on hold
--   today     received, allocated, released, transferred and delivered today
--
-- get_inventory_dashboard also counted "allocations awaiting review" with statuses no
-- allocation ever has, so it always read 0; it now counts bookings waiting for a car.

create or replace function public.get_inventory_dashboard_insights(target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid;
  today date := timezone('Asia/Kolkata', now())::date;
  result jsonb;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  select profile_row.organization_id into current_organization_id
  from public.profiles profile_row
  where profile_row.id = auth.uid() and profile_row.active and profile_row.deleted_at is null;
  if current_organization_id is null
    or not app_private.has_permission(current_organization_id, 'inventory.view')
  then
    raise exception using errcode = '42501', message = 'INVENTORY_VIEW_REQUIRED';
  end if;
  if target_branch_id is not null
    and not app_private.can_access_branch(current_organization_id, target_branch_id)
  then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;

  with branches as materialized (
    select branch_row.id, branch_row.name
    from public.branches branch_row
    where branch_row.organization_id = current_organization_id
      and branch_row.deleted_at is null
      and (target_branch_id is null or branch_row.id = target_branch_id)
      and app_private.can_access_branch(current_organization_id, branch_row.id)
  ),
  all_branches as materialized (
    -- Every branch the caller can see, for "free in another branch" even when one is picked.
    select branch_row.id, branch_row.name
    from public.branches branch_row
    where branch_row.organization_id = current_organization_id
      and branch_row.deleted_at is null
      and app_private.can_access_branch(current_organization_id, branch_row.id)
  ),
  units as materialized (
    select unit_row.id, unit_row.branch_id, unit_row.variant_id, unit_row.vin, unit_row.color,
      unit_row.status, unit_row.updated_at, unit_row.created_at, unit_row.received_at,
      greatest(0, today - timezone('Asia/Kolkata', coalesce(unit_row.received_at, unit_row.created_at))::date) as days_in_stock,
      model_row.name || ' ' || variant_row.name as vehicle,
      coalesce(variant_row.ex_showroom_price, 0) as price
    from public.stock_units unit_row
    join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
    join public.vehicle_models model_row on model_row.id = variant_row.model_id
    where unit_row.organization_id = current_organization_id
      and unit_row.deleted_at is null
      and unit_row.status <> 'DELIVERED'
      and unit_row.branch_id in (select id from all_branches)
  ),
  waiting as materialized (
    select booking_row.id, booking_row.booking_number, booking_row.branch_id, booking_row.variant_id,
      booking_row.color, booking_row.created_at, booking_row.expected_delivery_date,
      branch_row.name as branch_name,
      customer_row.full_name as customer_name,
      consultant_row.full_name as consultant_name,
      model_row.name || ' ' || variant_row.name as vehicle,
      greatest(0, today - timezone('Asia/Kolkata', booking_row.created_at)::date) as days_waiting,
      booking_row.expected_delivery_date - today as days_to_delivery
    from public.bookings booking_row
    join branches branch_row on branch_row.id = booking_row.branch_id
    left join public.customers customer_row on customer_row.id = booking_row.customer_id
    left join public.profiles consultant_row on consultant_row.id = booking_row.assigned_user_id
    left join public.vehicle_variants variant_row on variant_row.id = booking_row.variant_id
    left join public.vehicle_models model_row on model_row.id = variant_row.model_id
    where booking_row.organization_id = current_organization_id
      and booking_row.deleted_at is null
      and booking_row.status in ('CONFIRMED', 'AWAITING_ALLOCATION')
      and not exists (
        select 1 from public.stock_allocations allocation_row
        where allocation_row.booking_id = booking_row.id
          and allocation_row.status in ('ALLOCATED', 'READY_FOR_DELIVERY', 'DELIVERED')
      )
  ),
  waiting_matched as materialized (
    select waiting.*,
      (select count(*) from units
        where units.status = 'AVAILABLE' and units.variant_id = waiting.variant_id
          and units.branch_id = waiting.branch_id
          and (waiting.color is null or lower(units.color) = lower(waiting.color))) as free_here,
      (select count(*) from units
        where units.status = 'AVAILABLE' and units.variant_id = waiting.variant_id
          and units.branch_id <> waiting.branch_id
          and (waiting.color is null or lower(units.color) = lower(waiting.color))) as free_elsewhere,
      (select count(*) from units
        where units.status in ('INCOMING', 'IN_TRANSIT') and units.variant_id = waiting.variant_id
          and (waiting.color is null or lower(units.color) = lower(waiting.color))) as on_the_way
    from waiting
  ),
  variant_supply as (
    select units.variant_id, min(units.vehicle) as vehicle,
      count(*) filter (where units.status = 'AVAILABLE' and units.branch_id in (select id from branches)) as free,
      count(*) filter (where units.status in ('INCOMING', 'IN_TRANSIT') and units.branch_id in (select id from branches)) as incoming
    from units group by units.variant_id
  ),
  variant_demand as (
    select waiting.variant_id, min(waiting.vehicle) as vehicle, count(*) as waiting
    from waiting where waiting.variant_id is not null group by waiting.variant_id
  ),
  unsold as materialized (
    select * from units
    where units.status in ('AVAILABLE', 'HOLD') and units.branch_id in (select id from branches)
  ),
  last_moves as (
    select distinct on (move_row.stock_unit_id) move_row.stock_unit_id, move_row.from_branch_id,
      move_row.to_branch_id, move_row.moved_at, move_row.reason
    from public.stock_movements move_row
    where move_row.organization_id = current_organization_id
      and move_row.stock_unit_id in (select id from units where status = 'IN_TRANSIT')
    order by move_row.stock_unit_id, move_row.moved_at desc
  )
  select jsonb_build_object(
    'waiting_summary', jsonb_build_object(
      'total', (select count(*) from waiting_matched),
      'can_allocate_now', (select count(*) from waiting_matched where free_here > 0),
      'free_elsewhere', (select count(*) from waiting_matched where free_here = 0 and free_elsewhere > 0),
      'on_the_way_only', (select count(*) from waiting_matched where free_here = 0 and free_elsewhere = 0 and on_the_way > 0),
      'no_stock', (select count(*) from waiting_matched where variant_id is not null and free_here = 0 and free_elsewhere = 0 and on_the_way = 0),
      'no_variant', (select count(*) from waiting_matched where variant_id is null),
      'due_7_days', (select count(*) from waiting_matched where days_to_delivery between 0 and 7),
      'overdue', (select count(*) from waiting_matched where days_to_delivery < 0)
    ),
    'waiting', coalesce((
      select jsonb_agg(to_jsonb(row_data) order by row_data.sort_due nulls last, row_data.created_at)
      from (
        select waiting_matched.id, waiting_matched.booking_number, waiting_matched.customer_name,
          waiting_matched.consultant_name, waiting_matched.branch_name, waiting_matched.vehicle,
          waiting_matched.color, waiting_matched.created_at, waiting_matched.expected_delivery_date,
          waiting_matched.days_waiting, waiting_matched.days_to_delivery,
          waiting_matched.free_here, waiting_matched.free_elsewhere, waiting_matched.on_the_way,
          waiting_matched.days_to_delivery as sort_due
        from waiting_matched
        order by waiting_matched.days_to_delivery nulls last, waiting_matched.created_at
        limit 12
      ) row_data
    ), '[]'::jsonb),
    'shortages', coalesce((
      select jsonb_agg(jsonb_build_object('variant_id', gap.variant_id, 'vehicle', gap.vehicle,
        'waiting', gap.waiting, 'free', gap.free, 'incoming', gap.incoming, 'short_by', gap.short_by)
        order by gap.short_by desc, gap.waiting desc)
      from (
        select variant_demand.variant_id, variant_demand.vehicle, variant_demand.waiting,
          coalesce(variant_supply.free, 0) as free, coalesce(variant_supply.incoming, 0) as incoming,
          variant_demand.waiting - coalesce(variant_supply.free, 0) - coalesce(variant_supply.incoming, 0) as short_by
        from variant_demand
        left join variant_supply on variant_supply.variant_id = variant_demand.variant_id
        where variant_demand.waiting > coalesce(variant_supply.free, 0)
        order by short_by desc, variant_demand.waiting desc
        limit 8
      ) gap
    ), '[]'::jsonb),
    'surplus', coalesce((
      -- Free cars nobody has booked: the ones to push to sales.
      select jsonb_agg(jsonb_build_object('variant_id', extra.variant_id, 'vehicle', extra.vehicle,
        'free', extra.free, 'waiting', extra.waiting) order by extra.free - extra.waiting desc)
      from (
        select variant_supply.variant_id, variant_supply.vehicle, variant_supply.free,
          coalesce(variant_demand.waiting, 0) as waiting
        from variant_supply
        left join variant_demand on variant_demand.variant_id = variant_supply.variant_id
        where variant_supply.free > coalesce(variant_demand.waiting, 0)
        order by variant_supply.free - coalesce(variant_demand.waiting, 0) desc
        limit 6
      ) extra
    ), '[]'::jsonb),
    'ageing', jsonb_build_object(
      'bands', jsonb_build_array(
        jsonb_build_object('band', '0-30', 'units', (select count(*) from unsold where days_in_stock <= 30),
          'value', (select coalesce(sum(price), 0) from unsold where days_in_stock <= 30)),
        jsonb_build_object('band', '31-60', 'units', (select count(*) from unsold where days_in_stock between 31 and 60),
          'value', (select coalesce(sum(price), 0) from unsold where days_in_stock between 31 and 60)),
        jsonb_build_object('band', '61-90', 'units', (select count(*) from unsold where days_in_stock between 61 and 90),
          'value', (select coalesce(sum(price), 0) from unsold where days_in_stock between 61 and 90)),
        jsonb_build_object('band', '90+', 'units', (select count(*) from unsold where days_in_stock > 90),
          'value', (select coalesce(sum(price), 0) from unsold where days_in_stock > 90))
      ),
      'unsold_units', (select count(*) from unsold),
      'unsold_value', (select coalesce(sum(price), 0) from unsold),
      'oldest', coalesce((
        select jsonb_agg(jsonb_build_object('id', old.id, 'vin', old.vin, 'vehicle', old.vehicle,
          'color', old.color, 'status', old.status, 'days', old.days_in_stock, 'price', old.price,
          'branch', (select name from all_branches where all_branches.id = old.branch_id))
          order by old.days_in_stock desc)
        from (select * from unsold order by days_in_stock desc, id limit 6) old
      ), '[]'::jsonb)
    ),
    'pipeline', jsonb_build_object(
      'incoming', coalesce((
        select jsonb_agg(jsonb_build_object('id', unit.id, 'vin', unit.vin, 'vehicle', unit.vehicle,
          'color', unit.color, 'since', unit.created_at,
          'branch', (select name from all_branches where all_branches.id = unit.branch_id))
          order by unit.created_at)
        from (select * from units where status = 'INCOMING' and branch_id in (select id from branches)
              order by created_at limit 8) unit
      ), '[]'::jsonb),
      'incoming_total', (select count(*) from units where status = 'INCOMING' and branch_id in (select id from branches)),
      'in_transit', coalesce((
        select jsonb_agg(jsonb_build_object('id', unit.id, 'vin', unit.vin, 'vehicle', unit.vehicle,
          'color', unit.color,
          'from_branch', (select name from all_branches where all_branches.id = last_moves.from_branch_id),
          'to_branch', (select name from all_branches where all_branches.id = coalesce(last_moves.to_branch_id, unit.branch_id)),
          'since', coalesce(last_moves.moved_at, unit.updated_at))
          order by coalesce(last_moves.moved_at, unit.updated_at))
        from (select * from units where status = 'IN_TRANSIT' and branch_id in (select id from branches)
              order by updated_at limit 8) unit
        left join last_moves on last_moves.stock_unit_id = unit.id
      ), '[]'::jsonb),
      'in_transit_total', (select count(*) from units where status = 'IN_TRANSIT' and branch_id in (select id from branches)),
      'on_hold', coalesce((
        select jsonb_agg(jsonb_build_object('id', unit.id, 'vin', unit.vin, 'vehicle', unit.vehicle,
          'color', unit.color, 'since', unit.updated_at,
          'branch', (select name from all_branches where all_branches.id = unit.branch_id))
          order by unit.updated_at)
        from (select * from units where status = 'HOLD' and branch_id in (select id from branches)
              order by updated_at limit 8) unit
      ), '[]'::jsonb),
      'on_hold_total', (select count(*) from units where status = 'HOLD' and branch_id in (select id from branches))
    ),
    'today', jsonb_build_object(
      'received', (
        select count(*) from public.stock_units unit_row
        where unit_row.organization_id = current_organization_id and unit_row.deleted_at is null
          and unit_row.branch_id in (select id from branches)
          and timezone('Asia/Kolkata', unit_row.received_at)::date = today),
      'allocated', (
        select count(*) from public.stock_allocations allocation_row
        where allocation_row.organization_id = current_organization_id
          and allocation_row.branch_id in (select id from branches)
          and timezone('Asia/Kolkata', allocation_row.allocated_at)::date = today),
      'released', (
        select count(*) from public.stock_allocations allocation_row
        where allocation_row.organization_id = current_organization_id
          and allocation_row.branch_id in (select id from branches)
          and timezone('Asia/Kolkata', allocation_row.released_at)::date = today),
      'transferred', (
        select count(*) from public.stock_movements move_row
        where move_row.organization_id = current_organization_id
          and move_row.movement_type = 'TRANSFER'
          and (move_row.from_branch_id in (select id from branches) or move_row.to_branch_id in (select id from branches))
          and timezone('Asia/Kolkata', move_row.moved_at)::date = today),
      'delivered', (
        select count(*) from public.booking_status_history history_row
        join public.bookings booking_row on booking_row.id = history_row.booking_id
        where history_row.organization_id = current_organization_id
          and history_row.to_status = 'DELIVERED'
          and booking_row.branch_id in (select id from branches)
          and timezone('Asia/Kolkata', history_row.created_at)::date = today)
    ),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name) from all_branches), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_inventory_dashboard_insights(uuid) from public, anon;
grant execute on function public.get_inventory_dashboard_insights(uuid) to authenticated;

-- get_inventory_dashboard: "allocation_pending" counted allocations in statuses that never
-- occur (ACTIVE/PENDING/SUGGESTED), so it always read 0. Count bookings waiting for a car.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_inventory_dashboard()'::regprocedure);
  old_text text := $o$      'allocation_pending', (
        select count(*)
        from public.stock_allocations allocation_row
        where allocation_row.organization_id = current_organization_id
          and allocation_row.status in ('ACTIVE', 'PENDING', 'SUGGESTED')
          and allocation_row.branch_id in (
            select accessible_row.id from accessible_branches accessible_row
          )
      )$o$;
  new_text text := $n$      'allocation_pending', (
        -- Bookings still waiting for a car (no allocation that holds a unit).
        select count(*)
        from public.bookings booking_row
        where booking_row.organization_id = current_organization_id
          and booking_row.deleted_at is null
          and booking_row.status in ('CONFIRMED', 'AWAITING_ALLOCATION')
          and booking_row.branch_id in (
            select accessible_row.id from accessible_branches accessible_row
          )
          and not exists (
            select 1 from public.stock_allocations allocation_row
            where allocation_row.booking_id = booking_row.id
              and allocation_row.status in ('ALLOCATED', 'READY_FOR_DELIVERY', 'DELIVERED')
          )
      )$n$;
begin
  if position('Bookings still waiting for a car' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_inventory_dashboard anchor not found: allocation_pending fix not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
