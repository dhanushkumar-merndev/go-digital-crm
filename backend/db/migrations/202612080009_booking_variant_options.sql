-- Options for the variant and colour on "Create booking" (AGENTS.md §54.2 §33):
--   * every active variant of the dealership, as "<model> <variant>"
--   * the colours of that variant found in stock (free or incoming) in the booking's branch,
--     so the consultant picks a colour that exists; any other colour can still be typed
--   * the variant the quotation's vehicle line names, pre-selected when it matches exactly
-- Needs booking.manage (the same permission as creating the booking).

create or replace function public.get_booking_variant_options(target_quotation_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid := app_private.current_tenant_organization();
  quotation_record public.quotations%rowtype;
  vehicle_line text;
  suggested uuid;
begin
  if current_organization_id is null
    or not app_private.has_permission(current_organization_id, 'booking.manage')
  then
    raise exception using errcode = '42501', message = 'BOOKING_MANAGE_PERMISSION_REQUIRED';
  end if;
  if target_quotation_id is not null then
    select * into quotation_record from public.quotations
    where id = target_quotation_id and organization_id = current_organization_id and deleted_at is null;
    if found then
      select lower(btrim(regexp_replace(item_row.description, '\s*\(.*\)\s*$', ''))) into vehicle_line
      from public.quotation_items item_row
      where item_row.quotation_id = quotation_record.id and item_row.item_type = 'VEHICLE'
        and item_row.deleted_at is null
      order by item_row.created_at
      limit 1;
      select variant_row.id into suggested
      from public.vehicle_variants variant_row
      join public.vehicle_models model_row on model_row.id = variant_row.model_id
      where variant_row.organization_id = current_organization_id and variant_row.active
        and vehicle_line is not null
        and (vehicle_line = lower(model_row.name || ' ' || variant_row.name)
             or vehicle_line = lower(variant_row.name)
             or vehicle_line = lower(model_row.name))
      order by (vehicle_line = lower(model_row.name || ' ' || variant_row.name)) desc,
        char_length(model_row.name || ' ' || variant_row.name) desc, variant_row.name
      limit 1;
    end if;
  end if;

  return jsonb_build_object(
    'suggested_variant_id', suggested,
    'variants', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', variant_row.id,
        'label', model_row.name || ' ' || variant_row.name,
        'colors', coalesce((
          select jsonb_agg(distinct unit_row.color order by unit_row.color)
          from public.stock_units unit_row
          where unit_row.variant_id = variant_row.id and unit_row.deleted_at is null
            and unit_row.color is not null
            and unit_row.status in ('AVAILABLE', 'INCOMING', 'IN_TRANSIT')
            and (quotation_record.branch_id is null or unit_row.branch_id = quotation_record.branch_id)
        ), '[]'::jsonb)
      ) order by model_row.name, variant_row.name)
      from public.vehicle_variants variant_row
      join public.vehicle_models model_row on model_row.id = variant_row.model_id
      where variant_row.organization_id = current_organization_id and variant_row.active
    ), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_booking_variant_options(uuid) from public, anon;
grant execute on function public.get_booking_variant_options(uuid) to authenticated;
