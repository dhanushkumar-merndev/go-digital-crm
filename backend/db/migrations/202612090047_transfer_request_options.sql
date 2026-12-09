-- Stock Transfer, easier to choose (owner request 2026-12-09).
--   get_transfer_request_options(to_branch, search, from_branch, model)
--     for "Request a car from another branch": the other branches with how many free cars
--     each holds, the models on offer, and up to 48 free cars with their photos, oldest first.
--   get_stock_transfer_page: each row also carries the car's photo / model cover and when it
--     last changed, for the transfer timeline.

create or replace function public.get_transfer_request_options(
  target_to_branch_id uuid,
  target_search text default null,
  target_from_branch_id uuid default null,
  target_model_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.move');
  search_text text := nullif(btrim(coalesce(target_search, '')), '');
begin
  if not app_private.can_access_branch(organization, target_to_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  return (
    with free_cars as materialized (
      select unit_row.id, unit_row.vin, unit_row.color, unit_row.photo_object_file_id,
             unit_row.branch_id, branch_row.name as branch_name,
             model_row.id as model_id, model_row.name as model_name, variant_row.name as variant_name,
             brand_row.name as brand_name,
             app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
             (current_date - coalesce(unit_row.received_at::date, unit_row.created_at::date)) as days_in_stock
      from public.stock_units unit_row
      join public.branches branch_row on branch_row.id = unit_row.branch_id and branch_row.deleted_at is null
      join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
      join public.vehicle_models model_row on model_row.id = variant_row.model_id
      left join public.vehicle_brands brand_row on brand_row.id = model_row.brand_id
      where unit_row.organization_id = organization and unit_row.deleted_at is null
        and unit_row.stock_class = 'SALE' and unit_row.status = 'AVAILABLE'
        and unit_row.branch_id <> target_to_branch_id
        and not exists (select 1 from public.stock_transfers open_row
                        where open_row.stock_unit_id = unit_row.id and open_row.status in ('REQUESTED', 'DISPATCHED'))
        and (search_text is null or model_row.name || ' ' || variant_row.name ilike '%' || search_text || '%'
             or unit_row.vin ilike '%' || search_text || '%' or coalesce(unit_row.color, '') ilike '%' || search_text || '%')
    ), matching as materialized (
      select * from free_cars
      where (target_from_branch_id is null or branch_id = target_from_branch_id)
        and (target_model_id is null or model_id = target_model_id)
    )
    select jsonb_build_object(
      'total_free', (select count(*) from free_cars),
      'total', (select count(*) from matching),
      -- Branch counts follow the model filter, model counts follow the branch filter, so each
      -- chip shows what picking it would leave.
      'branches', coalesce((
        select jsonb_agg(jsonb_build_object('id', branch_id, 'name', branch_name, 'free_cars', cars)
          order by cars desc, branch_name)
        from (select branch_id, branch_name, count(*) as cars from free_cars
              where target_model_id is null or model_id = target_model_id
              group by branch_id, branch_name) by_branch), '[]'::jsonb),
      'models', coalesce((
        select jsonb_agg(jsonb_build_object('id', model_id, 'name', model_name, 'free_cars', cars)
          order by cars desc, model_name)
        from (select model_id, model_name, count(*) as cars from free_cars
              where target_from_branch_id is null or branch_id = target_from_branch_id
              group by model_id, model_name) by_model), '[]'::jsonb),
      'cars', coalesce((
        select jsonb_agg(jsonb_build_object(
          'stock_unit_id', car.id, 'vin', car.vin, 'color', car.color,
          'vehicle', car.model_name || ' ' || car.variant_name,
          'brand', car.brand_name, 'model', car.model_name, 'variant', car.variant_name,
          'branch_id', car.branch_id, 'branch_name', car.branch_name,
          'days_in_stock', car.days_in_stock,
          'photo_object_file_id', car.photo_object_file_id, 'cover_image_id', car.cover_image_id)
          order by car.days_in_stock desc, car.model_name, car.vin)
        from (select * from matching order by days_in_stock desc, model_name, vin limit 48) car), '[]'::jsonb)));
end;
$$;
revoke all on function public.get_transfer_request_options(uuid, text, uuid, uuid) from public, anon;
grant execute on function public.get_transfer_request_options(uuid, text, uuid, uuid) to authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_stock_transfer_page(text, uuid, text, integer, integer, date, date)'::regprocedure);
  target text;
begin
  if position('photo_object_file_id' in definition) > 0 then
    return;
  end if;
  target := $o$    select scoped.*, unit_row.vin, unit_row.color, model_row.name || ' ' || variant_row.name as vehicle,$o$;
  if position(target in definition) = 0 then raise exception 'transfer page select anchor not found'; end if;
  definition := replace(definition, target, $n$    select scoped.*, unit_row.vin, unit_row.color, model_row.name || ' ' || variant_row.name as vehicle,
      unit_row.photo_object_file_id, app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,$n$);
  target := $o$        'can_send', page_row.can_send, 'can_receive', page_row.can_receive)$o$;
  if position(target in definition) = 0 then raise exception 'transfer page row anchor not found'; end if;
  definition := replace(definition, target, $n$        'can_send', page_row.can_send, 'can_receive', page_row.can_receive,
        'photo_object_file_id', page_row.photo_object_file_id, 'cover_image_id', page_row.cover_image_id,
        'updated_at', page_row.updated_at)$n$);
  execute definition;
end;
$patch$;
