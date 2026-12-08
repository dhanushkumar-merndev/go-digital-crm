-- Stock Ageing (AGENTS.md §54.7 §14): unsold sales cars only, with a per-variant summary and a
-- suggested action.
--   * get_stock_unit_page gains status 'UNSOLD' (available, reserved, on hold, incoming, in transit):
--     the cars still to be sold. Allocated, ready and delivered cars are not ageing stock.
--   * get_stock_ageing_summary: per variant (in the caller's branches) the unsold count, average
--     and oldest age, value, waiting bookings here and in other branches, open enquiries, and the
--     action to take: allocate, transfer, discount approval, push to sales, or none.

do $patch$
declare
  definition text := pg_get_functiondef('public.get_stock_unit_page(text, integer, integer, text, uuid, text, text, date, date)'::regprocedure);
  old_check text := $o$    'ALL', 'IN_STOCK', 'INCOMING',$o$;
  new_check text := $n$    'ALL', 'IN_STOCK', 'UNSOLD', 'INCOMING',$n$;
  old_where text := $o$      or (normalized_status = 'IN_STOCK' and scoped_row.status <> 'DELIVERED')$o$;
  new_where text := $n$      or (normalized_status = 'IN_STOCK' and scoped_row.status <> 'DELIVERED')
      or (normalized_status = 'UNSOLD' and scoped_row.status in ('AVAILABLE', 'RESERVED', 'HOLD', 'INCOMING', 'IN_TRANSIT'))$n$;
begin
  if position('''UNSOLD''' in definition) > 0 then
    return;
  end if;
  if position(old_check in definition) = 0 or position(old_where in definition) = 0 then
    raise exception 'get_stock_unit_page anchor not found: unsold filter not applied';
  end if;
  execute replace(replace(definition, old_check, new_check), old_where, new_where);
end;
$patch$;

create or replace function public.get_stock_ageing_summary(target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.view');
  result jsonb;
begin
  if target_branch_id is not null and not app_private.can_access_branch(organization, target_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  with accessible as materialized (
    select branch_row.id from public.branches branch_row
    where branch_row.organization_id = organization and branch_row.deleted_at is null
      and (target_branch_id is null or branch_row.id = target_branch_id)
      and app_private.can_access_branch(organization, branch_row.id)
  ), unsold as materialized (
    select unit_row.id, unit_row.variant_id, unit_row.branch_id,
      (current_date - coalesce(unit_row.received_at::date, unit_row.created_at::date)) as age_days,
      coalesce(variant_row.ex_showroom_price, 0) as price,
      model_row.name as model_name, variant_row.name as variant_name
    from public.stock_units unit_row
    join accessible on accessible.id = unit_row.branch_id
    join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
    join public.vehicle_models model_row on model_row.id = variant_row.model_id
    where unit_row.organization_id = organization and unit_row.deleted_at is null
      and unit_row.stock_class = 'SALE'
      and unit_row.status in ('AVAILABLE', 'RESERVED', 'HOLD', 'INCOMING', 'IN_TRANSIT')
  ), waiting as materialized (
    select booking_row.variant_id, booking_row.branch_id, count(*) as bookings
    from public.bookings booking_row
    where booking_row.organization_id = organization and booking_row.deleted_at is null
      and booking_row.status in ('CONFIRMED', 'AWAITING_ALLOCATION')
      and booking_row.variant_id in (select variant_id from unsold)
      and not exists (select 1 from public.stock_allocations allocation_row
                      where allocation_row.booking_id = booking_row.id and allocation_row.status = 'ALLOCATED')
    group by 1, 2
  ), variants as materialized (
    select unsold.variant_id, min(unsold.model_name) as model_name, min(unsold.variant_name) as variant_name,
      count(*) as units, round(avg(unsold.age_days)) as avg_age, max(unsold.age_days) as oldest_age,
      count(*) filter (where unsold.age_days > 90) as over_90, count(*) filter (where unsold.age_days between 61 and 90) as d61_90,
      sum(unsold.price) as value,
      coalesce((select sum(bookings) from waiting where waiting.variant_id = unsold.variant_id
                and waiting.branch_id in (select id from accessible)), 0) as waiting_here,
      coalesce((select sum(bookings) from waiting where waiting.variant_id = unsold.variant_id
                and waiting.branch_id not in (select id from accessible)), 0) as waiting_elsewhere,
      (select branch_row.name from waiting join public.branches branch_row on branch_row.id = waiting.branch_id
       where waiting.variant_id = unsold.variant_id and waiting.branch_id not in (select id from accessible)
       order by waiting.bookings desc limit 1) as busiest_other_branch,
      (select count(*) from public.leads lead_row
       where lead_row.organization_id = organization and lead_row.deleted_at is null
         and lead_row.branch_id in (select id from accessible)
         and lead_row.lifecycle_status <> 'Lost'
         and lead_row.created_at >= now() - interval '90 days'
         and lead_row.interested_model ilike '%' || min(unsold.model_name) || '%') as open_enquiries
    from unsold group by unsold.variant_id
  )
  select jsonb_build_object(
    'bands', jsonb_build_object(
      '0-30', (select count(*) from unsold where age_days <= 30),
      '31-60', (select count(*) from unsold where age_days between 31 and 60),
      '61-90', (select count(*) from unsold where age_days between 61 and 90),
      '90+', (select count(*) from unsold where age_days > 90)),
    'band_values', jsonb_build_object(
      '0-30', (select coalesce(sum(price), 0) from unsold where age_days <= 30),
      '31-60', (select coalesce(sum(price), 0) from unsold where age_days between 31 and 60),
      '61-90', (select coalesce(sum(price), 0) from unsold where age_days between 61 and 90),
      '90+', (select coalesce(sum(price), 0) from unsold where age_days > 90)),
    'unsold_units', (select count(*) from unsold),
    'unsold_value', (select coalesce(sum(price), 0) from unsold),
    'avg_age', (select round(avg(age_days)) from unsold),
    'variants', coalesce((
      select jsonb_agg(jsonb_build_object(
        'variant_id', variant_id, 'vehicle', model_name || ' ' || variant_name, 'units', units,
        'avg_age', avg_age, 'oldest_age', oldest_age, 'over_90', over_90, 'd61_90', d61_90,
        'value', value, 'waiting_here', waiting_here, 'waiting_elsewhere', waiting_elsewhere,
        'busiest_other_branch', busiest_other_branch, 'open_enquiries', open_enquiries,
        'action', case
          when waiting_here > 0 then 'ALLOCATE'
          when waiting_elsewhere > 0 then 'TRANSFER'
          when oldest_age > 90 then 'DISCOUNT'
          when oldest_age > 60 then 'PUSH_SALES'
          else 'NONE' end)
        order by oldest_age desc, units desc)
      from variants), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_stock_ageing_summary(uuid) from public, anon;
grant execute on function public.get_stock_ageing_summary(uuid) to authenticated;
