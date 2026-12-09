-- A new vehicle in one request (owner request 2026-12-09): when a car arrives whose brand, model
-- or variant is not in the list yet (e.g. Maruti Suzuki · Swift · ZXi Plus in Pearl Arctic
-- White), Inventory asks for the whole vehicle at once instead of brand, then model, then
-- variant. Approval creates whatever is missing (brand, model, variant, colour) and reuses
-- what already exists. Patched into the 0040 functions from their live bodies.

alter table public.master_data_requests drop constraint if exists master_data_requests_kind_check;
alter table public.master_data_requests add constraint master_data_requests_kind_check
  check (kind in ('COLOUR', 'MODEL', 'VARIANT', 'ACCESSORY', 'VEHICLE'));

do $migration$
declare
  definition text;
  target text;
begin
  -- request_master_data: accept VEHICLE (brand, model, variant names; optional colour).
  definition := pg_get_functiondef('public.request_master_data(text, jsonb, text, text, uuid)'::regprocedure);
  if position('''VEHICLE''' in definition) = 0 then
    target := $o$  if kind_key not in ('COLOUR', 'MODEL', 'VARIANT', 'ACCESSORY') then$o$;
    if position(target in definition) = 0 then raise exception 'request_master_data kind anchor not found'; end if;
    definition := replace(definition, target,
      $n$  if kind_key = 'VEHICLE' then
    -- name = "Brand Model Variant", built here so the same vehicle cannot be asked twice.
    if char_length(btrim(coalesce(target_values ->> 'brand', ''))) not between 2 and 60
       or char_length(btrim(coalesce(target_values ->> 'model', ''))) not between 1 and 60
       or char_length(btrim(coalesce(target_values ->> 'variant', ''))) not between 1 and 80 then
      raise exception using errcode = '22023', message = 'MASTER_DATA_VEHICLE_DETAILS_REQUIRED';
    end if;
    item_name := btrim(target_values ->> 'brand') || ' ' || btrim(target_values ->> 'model') || ' '
      || btrim(target_values ->> 'variant');
    if exists (
      select 1 from public.vehicle_variants variant_row
      join public.vehicle_models model_row on model_row.id = variant_row.model_id
      join public.vehicle_brands brand_row on brand_row.id = model_row.brand_id
      where variant_row.organization_id = organization and variant_row.active and model_row.active and brand_row.active
        and lower(brand_row.name) = lower(btrim(target_values ->> 'brand'))
        and lower(model_row.name) = lower(btrim(target_values ->> 'model'))
        and lower(variant_row.name) = lower(btrim(target_values ->> 'variant'))) then
      raise exception using errcode = '23505', message = 'MASTER_DATA_ALREADY_EXISTS';
    end if;
  end if;
  if kind_key not in ('COLOUR', 'MODEL', 'VARIANT', 'ACCESSORY', 'VEHICLE') then$n$);
    target := $o$  values_clean := jsonb_build_object('name', item_name);$o$;
    if position(target in definition) = 0 then raise exception 'request_master_data values anchor not found'; end if;
    definition := replace(definition, target, target || $n$
  if kind_key = 'VEHICLE' then
    values_clean := values_clean || jsonb_build_object(
      'brand', btrim(target_values ->> 'brand'), 'model', btrim(target_values ->> 'model'),
      'variant', btrim(target_values ->> 'variant'),
      'color', nullif(btrim(coalesce(target_values ->> 'color', '')), ''));
  end if;$n$);
    target := $o$  if kind_key = 'COLOUR' then
    if exists (select 1 from public.vehicle_colours$o$;
    if position(target in definition) = 0 then raise exception 'request_master_data colour anchor not found'; end if;
    definition := replace(definition, target, $n$  if kind_key = 'VEHICLE' then
    null; -- checked above
  elsif kind_key = 'COLOUR' then
    if exists (select 1 from public.vehicle_colours$n$);
    -- A vehicle request goes to the master-data approvers, like a model or variant.
    execute definition;
  end if;

  -- decide_master_data_request: approving a VEHICLE creates the missing pieces.
  definition := pg_get_functiondef('public.decide_master_data_request(uuid, bigint, text, text)'::regprocedure);
  if position('''VEHICLE''' in definition) = 0 then
    target := $o$    if request_row.kind = 'COLOUR' then
      insert into public.vehicle_colours$o$;
    if position(target in definition) = 0 then raise exception 'decide_master_data_request anchor not found'; end if;
    definition := replace(definition, target, $n$    if request_row.kind = 'VEHICLE' then
      insert into public.vehicle_brands (organization_id, name, active)
      values (organization, request_row.requested ->> 'brand', true)
      on conflict (organization_id, name) do update set active = true;
      insert into public.vehicle_models (organization_id, brand_id, name, active)
      values (organization,
        (select id from public.vehicle_brands where organization_id = organization and name = request_row.requested ->> 'brand'),
        request_row.requested ->> 'model', true)
      on conflict (organization_id, brand_id, name) do update set active = true;
      insert into public.vehicle_variants (organization_id, model_id, name, specifications, active)
      values (organization,
        (select model_row.id from public.vehicle_models model_row
         join public.vehicle_brands brand_row on brand_row.id = model_row.brand_id
         where model_row.organization_id = organization and model_row.name = request_row.requested ->> 'model'
           and brand_row.name = request_row.requested ->> 'brand'),
        request_row.requested ->> 'variant', '{}'::jsonb, true)
      on conflict (organization_id, model_id, name) do update set active = true
      returning id into item;
      if request_row.requested ->> 'color' is not null then
        insert into public.vehicle_colours (organization_id, name, active)
        values (organization, request_row.requested ->> 'color', true)
        on conflict (organization_id, name) do update set active = true;
      end if;
    elsif request_row.kind = 'COLOUR' then
      insert into public.vehicle_colours$n$);
    execute definition;
  end if;

  -- The requests list shows the vehicle's parts.
  definition := pg_get_functiondef('public.get_master_data_request_page(text, integer, integer)'::regprocedure);
  if position('''vehicle_brand''' in definition) = 0 then
    target := $o$          'price', page_row.requested ->> 'price', 'note', page_row.note,$o$;
    if position(target in definition) = 0 then raise exception 'get_master_data_request_page anchor not found'; end if;
    definition := replace(definition, target, target || $n$
          'vehicle_brand', page_row.requested ->> 'brand', 'vehicle_model', page_row.requested ->> 'model',
          'vehicle_variant', page_row.requested ->> 'variant', 'vehicle_color', page_row.requested ->> 'color',$n$);
    execute definition;
  end if;
end;
$migration$;

-- Variants must carry the six standard specifications (validate_comparison_specifications).
-- An approved request saves them as "Not available"; the admin fills them in Master Data later.
-- This also fixes the single-variant approval from 0040, which sent empty specifications.
do $specs$
declare
  definition text := pg_get_functiondef('public.decide_master_data_request(uuid, bigint, text, text)'::regprocedure);
begin
  if position($o$'{}'::jsonb$o$ in definition) > 0 then
    execute replace(definition, $o$'{}'::jsonb$o$,
      $n$jsonb_build_object('battery_capacity', 'Not available', 'fast_charging', 'Not available',
        'power', 'Not available', 'range', 'Not available', 'torque', 'Not available',
        'warranty', 'Not available')$n$);
  end if;
end;
$specs$;

-- Brands and models for the "Request a variant / model" dialogs. The API serves only listed
-- tables, so the pickers read them through this function instead of the tables directly.
create or replace function public.get_vehicle_request_options()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null or organization is null
     or not (app_private.has_permission(organization, 'inventory.view')
             or app_private.has_permission(organization, 'accessories.view')
             or app_private.has_permission(organization, 'integration.manage')) then
    raise exception using errcode = '42501', message = 'MASTER_DATA_REQUEST_NOT_ALLOWED';
  end if;
  return jsonb_build_object(
    'brands', coalesce((select jsonb_agg(jsonb_build_object('id', brand_row.id, 'name', brand_row.name) order by brand_row.name)
      from public.vehicle_brands brand_row where brand_row.organization_id = organization and brand_row.active), '[]'::jsonb),
    'models', coalesce((select jsonb_agg(jsonb_build_object('id', model_row.id, 'name', brand_row.name || ' ' || model_row.name)
        order by brand_row.name, model_row.name)
      from public.vehicle_models model_row
      join public.vehicle_brands brand_row on brand_row.id = model_row.brand_id
      where model_row.organization_id = organization and model_row.active and brand_row.active), '[]'::jsonb));
end;
$$;
revoke all on function public.get_vehicle_request_options() from public, anon;
grant execute on function public.get_vehicle_request_options() to authenticated;
