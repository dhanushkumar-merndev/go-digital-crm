-- "By model": every model with its counts in one place, for the Vehicle Inventory tab and the
-- dashboard model donut. One aggregate over the caller's branches (or one branch):
--   in_stock (sales cars not delivered), available, allocated (reserved + allocated), ready,
--   on_hold, incoming (arriving or in transit), on_order (still due on open stock orders),
--   demo_fleet (active test-drive cars), bookings_waiting (confirmed, no car yet)
-- plus a variant x colour breakdown per model. Models with nothing anywhere are still listed,
-- so a missing model shows as zero instead of disappearing.

create or replace function public.get_inventory_model_summary(
  target_branch_id uuid default null,
  target_search text default ''
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.view');
  branch_ids uuid[];
  search_text text := lower(btrim(coalesce(target_search, '')));
  result jsonb;
begin
  if char_length(search_text) > 100 then
    raise exception using errcode = '22023', message = 'SEARCH_TOO_LONG';
  end if;
  if target_branch_id is not null and not app_private.can_access_branch(organization, target_branch_id) then
    raise exception using errcode = '42501', message = 'INVENTORY_BRANCH_SCOPE_DENIED';
  end if;
  select coalesce(array_agg(branch_row.id), array[]::uuid[]) into branch_ids
  from public.branches branch_row
  where branch_row.organization_id = organization and branch_row.deleted_at is null
    and (target_branch_id is null or branch_row.id = target_branch_id)
    and app_private.can_access_branch(organization, branch_row.id);

  with models as materialized (
    select model_row.id, model_row.name, brand_row.name as brand_name,
      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id
    from public.vehicle_models model_row
    join public.vehicle_brands brand_row on brand_row.id = model_row.brand_id
    where model_row.organization_id = organization and model_row.active
      and (search_text = '' or lower(model_row.name) like '%' || search_text || '%'
           or lower(brand_row.name) like '%' || search_text || '%')
  ), units as materialized (
    select variant_row.model_id, variant_row.id as variant_id, variant_row.name as variant_name,
      coalesce(nullif(btrim(unit_row.color), ''), 'Any colour') as color, unit_row.status,
      unit_row.stock_class, fleet_row.retired_at
    from public.stock_units unit_row
    join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
    left join public.test_drive_fleet_vehicles fleet_row on fleet_row.stock_unit_id = unit_row.id
    where unit_row.organization_id = organization and unit_row.deleted_at is null
      and unit_row.branch_id = any(branch_ids)
      and variant_row.model_id in (select id from models)
  ), sales as (
    select * from units where stock_class = 'SALE' and status <> 'DELIVERED'
  ), orders as (
    select variant_row.model_id, sum(order_row.quantity - order_row.received_quantity)::int as due
    from public.stock_orders order_row
    join public.vehicle_variants variant_row on variant_row.id = order_row.variant_id
    where order_row.organization_id = organization and order_row.branch_id = any(branch_ids)
      and order_row.status in ('ORDERED', 'DISPATCHED')
    group by variant_row.model_id
  ), waiting as (
    select variant_row.model_id, count(*)::int as bookings
    from public.bookings booking_row
    join public.vehicle_variants variant_row on variant_row.id = booking_row.variant_id
    where booking_row.organization_id = organization and booking_row.deleted_at is null
      and booking_row.branch_id = any(branch_ids)
      and booking_row.status in ('CONFIRMED', 'AWAITING_ALLOCATION')
    group by variant_row.model_id
  ), per_model as (
    select model_row.id, model_row.name, model_row.brand_name, model_row.cover_image_id,
      (select count(*) from sales where sales.model_id = model_row.id)::int as in_stock,
      (select count(*) from sales where sales.model_id = model_row.id and status = 'AVAILABLE')::int as available,
      (select count(*) from sales where sales.model_id = model_row.id and status in ('RESERVED', 'ALLOCATED'))::int as allocated,
      (select count(*) from sales where sales.model_id = model_row.id and status = 'READY_FOR_DELIVERY')::int as ready,
      (select count(*) from sales where sales.model_id = model_row.id and status = 'HOLD')::int as on_hold,
      (select count(*) from sales where sales.model_id = model_row.id and status in ('INCOMING', 'IN_TRANSIT'))::int as incoming,
      coalesce((select due from orders where orders.model_id = model_row.id), 0) as on_order,
      (select count(*) from units where units.model_id = model_row.id and stock_class = 'TEST_DRIVE'
         and retired_at is null)::int as demo_fleet,
      coalesce((select bookings from waiting where waiting.model_id = model_row.id), 0) as bookings_waiting,
      coalesce((
        select jsonb_agg(jsonb_build_object('variant', breakdown.variant_name, 'color', breakdown.color,
          'in_stock', breakdown.in_stock, 'available', breakdown.available,
          'allocated', breakdown.allocated, 'ready', breakdown.ready, 'incoming', breakdown.incoming)
          order by breakdown.variant_name, breakdown.color)
        from (
          select variant_name, color, count(*)::int as in_stock,
            count(*) filter (where status = 'AVAILABLE')::int as available,
            count(*) filter (where status in ('RESERVED', 'ALLOCATED'))::int as allocated,
            count(*) filter (where status = 'READY_FOR_DELIVERY')::int as ready,
            count(*) filter (where status in ('INCOMING', 'IN_TRANSIT'))::int as incoming
          from sales where sales.model_id = model_row.id
          group by variant_name, color
        ) breakdown
      ), '[]'::jsonb) as variants
    from models model_row
  )
  select jsonb_build_object(
    'models', coalesce(jsonb_agg(to_jsonb(per_model) order by per_model.in_stock desc,
                                 per_model.brand_name, per_model.name), '[]'::jsonb),
    'totals', jsonb_build_object(
      'models', count(*),
      'in_stock', coalesce(sum(in_stock), 0),
      'available', coalesce(sum(available), 0),
      'allocated', coalesce(sum(allocated), 0),
      'ready', coalesce(sum(ready), 0),
      'on_order', coalesce(sum(on_order), 0),
      'demo_fleet', coalesce(sum(demo_fleet), 0),
      'bookings_waiting', coalesce(sum(bookings_waiting), 0),
      'short_models', count(*) filter (where bookings_waiting > available)
    )
  ) into result
  from per_model;
  return result;
end;
$$;

revoke all on function public.get_inventory_model_summary(uuid, text) from public, anon;
grant execute on function public.get_inventory_model_summary(uuid, text) to authenticated;
