-- Vehicle, accessory, and test-drive vehicle image support + Inventory Dashboard visual showcase.
--
-- 1. accessories.image_object_file_id and stock_units.photo_object_file_id store private Tigris
--    photos uploaded via presign-upload / object-upload-finalize.
-- 2. app_private.vehicle_cover_image_id resolves the catalog cover image when a dealership model
--    is linked to a Global Vehicle Catalog entry.
-- 3. authorize_object_action allows Inventory users with document.upload / document.download to
--    attach and view organization-level accessory photos.
-- 4. Inventory dashboard, stock lists, accessories catalog, and test-drive RPCs return image IDs
--    without changing existing query parameters or breaking backwards compatibility.

alter table public.accessories
  add column if not exists image_object_file_id uuid references public.object_files(id) on delete set null;

alter table public.stock_units
  add column if not exists photo_object_file_id uuid references public.object_files(id) on delete set null;

create or replace function app_private.vehicle_cover_image_id(target_catalog_entry_id uuid)
returns uuid
language sql
stable
set search_path to ''
as $$
  select i.id
  from public.vehicle_catalog_images i
  where target_catalog_entry_id is not null
    and i.entry_id = target_catalog_entry_id
    and i.deleted_at is null
  order by i.sort_order, i.created_at
  limit 1;
$$;

revoke all on function app_private.vehicle_cover_image_id(uuid) from public, anon;
grant execute on function app_private.vehicle_cover_image_id(uuid) to authenticated, service_role;

-- Allow Inventory users to upload/view dealership accessory photos stored under resource_type = 'organization'.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.authorize_object_action(uuid, uuid, text, uuid, text)'::regprocedure
  );
  old_text text := $o$            onboarding_owner
            or onboarding_reviewer
            or app_private.has_organization_wide_scope(target_organization_id)$o$;
  new_text text := $n$            onboarding_owner
            or onboarding_reviewer
            or app_private.has_organization_wide_scope(target_organization_id)
            or app_private.has_permission(target_organization_id, 'inventory.manage')
            or app_private.has_permission(target_organization_id, 'inventory.view')$n$;
begin
  if position('has_permission(target_organization_id, ''inventory.manage'')' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'authorize_object_action anchor not found';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- Save or clear a specific vehicle's photo on a stock unit (used for Inventory & Test Drive cars).
create or replace function public.set_stock_unit_photo(
  target_stock_unit_id uuid,
  expected_version integer,
  target_photo_object_file_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  stock_record public.stock_units%rowtype;
  updated_record public.stock_units%rowtype;
begin
  if target_stock_unit_id is null or expected_version is null then
    raise exception using errcode = '22023', message = 'STOCK_UNIT_ID_REQUIRED';
  end if;

  select * into stock_record
  from public.stock_units
  where id = target_stock_unit_id and deleted_at is null
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'STOCK_UNIT_NOT_FOUND';
  end if;

  if not (
    app_private.has_permission(stock_record.organization_id, 'inventory.update')
    or app_private.has_permission(stock_record.organization_id, 'inventory.manage')
  ) or not app_private.can_access_inventory_unit(stock_record.organization_id, stock_record.id) then
    raise exception using errcode = '42501', message = 'INVENTORY_UPDATE_PERMISSION_REQUIRED';
  end if;

  if stock_record.version <> expected_version then
    raise exception using errcode = '40001', message = 'INVENTORY_VERSION_CONFLICT';
  end if;

  if target_photo_object_file_id is not null and not exists (
    select 1
    from public.object_files f
    where f.id = target_photo_object_file_id
      and f.organization_id = stock_record.organization_id
      and f.deleted_at is null
  ) then
    raise exception using errcode = '22023', message = 'INVALID_STOCK_UNIT_PHOTO';
  end if;

  update public.stock_units
  set photo_object_file_id = target_photo_object_file_id,
      version = version + 1,
      updated_at = now()
  where id = stock_record.id
  returning * into updated_record;

  return jsonb_build_object(
    'id', updated_record.id,
    'version', updated_record.version,
    'photo_object_file_id', updated_record.photo_object_file_id
  );
end;
$$;

revoke all on function public.set_stock_unit_photo(uuid, integer, uuid) from public, anon;
grant execute on function public.set_stock_unit_photo(uuid, integer, uuid) to authenticated;

-- Accessories catalog + upsert with image_object_file_id.
create or replace function public.get_accessories_catalog(
  target_category text default null,
  target_search text default null,
  target_page integer default 1,
  target_page_size integer default 25
)
returns jsonb
language plpgsql
stable security definer
set search_path to ''
as $$
declare
  current_organization_id uuid;
  search_term text := left(trim(coalesce(target_search, '')), 100);
  category_filter text := nullif(trim(coalesce(target_category, '')), '');
  page_size integer := case when target_page_size in (25, 50, 100) then target_page_size else 25 end;
  offset_rows integer;
  records jsonb;
  total_count integer;
  catalog_kpis jsonb;
begin
  current_organization_id := app_private.current_tenant_organization();
  if auth.uid() is null or current_organization_id is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;

  offset_rows := greatest(0, (greatest(coalesce(target_page, 1), 1) - 1) * page_size);

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id,
    'name', a.name,
    'part_number', a.part_number,
    'category', a.category,
    'price', a.price,
    'stock_quantity', a.stock_quantity,
    'oem', a.oem,
    'active', a.active,
    'image_object_file_id', a.image_object_file_id,
    'created_at', a.created_at
  ) order by a.name, a.id), '[]'::jsonb)
  into records
  from (
    select id, name, part_number, category, price, stock_quantity, oem, active, image_object_file_id, created_at
    from public.accessories
    where organization_id = current_organization_id
      and (category_filter is null or category = category_filter)
      and (search_term = '' or name ilike '%' || search_term || '%' or part_number ilike '%' || search_term || '%')
    order by name, id
    limit page_size offset offset_rows
  ) a;

  select count(*)::integer into total_count
  from public.accessories
  where organization_id = current_organization_id
    and (category_filter is null or category = category_filter)
    and (search_term = '' or name ilike '%' || search_term || '%' or part_number ilike '%' || search_term || '%');

  select jsonb_build_object(
    'total_items', count(*)::integer,
    'active_items', (count(*) filter (where active))::integer,
    'low_stock', (count(*) filter (where active and stock_quantity <= 3))::integer,
    'oem_items', (count(*) filter (where active and oem))::integer
  )
  into catalog_kpis
  from public.accessories
  where organization_id = current_organization_id;

  return jsonb_build_object('records', records, 'total', total_count, 'kpis', catalog_kpis);
end;
$$;

drop function if exists public.upsert_accessory(uuid, text, text, text, numeric, integer, boolean, boolean);

create or replace function public.upsert_accessory(
  target_id uuid default null,
  target_name text default null,
  target_part_number text default null,
  target_category text default null,
  target_price numeric default 0,
  target_stock integer default 0,
  target_oem boolean default true,
  target_active boolean default true,
  target_image_object_file_id uuid default null,
  target_clear_image boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  current_organization_id uuid;
  accessory_record public.accessories%rowtype;
begin
  current_organization_id := app_private.current_tenant_organization();
  if auth.uid() is null or current_organization_id is null
    or not (
      app_private.has_permission(current_organization_id, 'inventory.manage')
      or app_private.has_permission(current_organization_id, 'integration.manage')
    ) then
    raise exception using errcode = '42501', message = 'INVENTORY_MANAGE_PERMISSION_REQUIRED';
  end if;

  if trim(coalesce(target_name, '')) = '' or trim(coalesce(target_part_number, '')) = '' then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_DATA';
  end if;

  if target_image_object_file_id is not null and not exists (
    select 1
    from public.object_files f
    where f.id = target_image_object_file_id
      and f.organization_id = current_organization_id
      and f.deleted_at is null
  ) then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_IMAGE';
  end if;

  if target_id is not null then
    update public.accessories set
      name = trim(target_name),
      part_number = upper(trim(target_part_number)),
      category = upper(trim(target_category)),
      price = target_price,
      stock_quantity = target_stock,
      oem = target_oem,
      active = target_active,
      image_object_file_id = case
        when target_clear_image then null
        when target_image_object_file_id is not null then target_image_object_file_id
        else image_object_file_id
      end,
      updated_at = now()
    where id = target_id and organization_id = current_organization_id
    returning * into accessory_record;

    if not found then
      raise exception using errcode = 'P0002', message = 'ACCESSORY_NOT_FOUND';
    end if;
  else
    insert into public.accessories (
      organization_id, name, part_number, category, price, stock_quantity, oem, active, image_object_file_id
    ) values (
      current_organization_id, trim(target_name), upper(trim(target_part_number)),
      upper(trim(target_category)), target_price, target_stock, target_oem, target_active,
      case when target_clear_image then null else target_image_object_file_id end
    )
    returning * into accessory_record;
  end if;

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    current_organization_id, auth.uid(), 'accessory.saved', 'accessory', accessory_record.id::text,
    jsonb_build_object('name', accessory_record.name, 'part_number', accessory_record.part_number)
  );

  return jsonb_build_object(
    'id', accessory_record.id,
    'name', accessory_record.name,
    'part_number', accessory_record.part_number,
    'category', accessory_record.category,
    'price', accessory_record.price,
    'stock_quantity', accessory_record.stock_quantity,
    'oem', accessory_record.oem,
    'active', accessory_record.active,
    'image_object_file_id', accessory_record.image_object_file_id,
    'created_at', accessory_record.created_at
  );
end;
$$;

revoke all on function public.upsert_accessory(uuid, text, text, text, numeric, integer, boolean, boolean, uuid, boolean) from public, anon;
grant execute on function public.upsert_accessory(uuid, text, text, text, numeric, integer, boolean, boolean, uuid, boolean) to authenticated;

create or replace function public.get_booking_accessories(target_booking_id uuid)
returns jsonb
language plpgsql
stable security definer
set search_path to ''
as $$
declare
  current_organization_id uuid;
  items jsonb;
begin
  current_organization_id := app_private.current_tenant_organization();
  if auth.uid() is null or current_organization_id is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', ba.id,
    'booking_id', ba.booking_id,
    'accessory_id', ba.accessory_id,
    'name', a.name,
    'part_number', a.part_number,
    'category', a.category,
    'quantity', ba.quantity,
    'unit_price', ba.unit_price,
    'status', ba.status,
    'fitted_by', ba.fitted_by,
    'fitted_at', ba.fitted_at,
    'image_object_file_id', a.image_object_file_id
  ) order by ba.created_at), '[]'::jsonb)
  into items
  from public.booking_accessories ba
  join public.accessories a on a.id = ba.accessory_id
  where ba.booking_id = target_booking_id and ba.organization_id = current_organization_id;

  return items;
end;
$$;

-- Patch get_inventory_dashboard to include model_showcase (with cover_image_id) and pipeline_breakdown.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_inventory_dashboard()'::regprocedure);
  a1_old text := $o$      branch_row.name as branch_name,
      model_row.name as model_name
    from public.stock_units stock_row
    join public.branches branch_row
      on branch_row.organization_id = stock_row.organization_id
     and branch_row.id = stock_row.branch_id
     and branch_row.deleted_at is null
    join public.vehicle_variants variant_row
      on variant_row.organization_id = stock_row.organization_id
     and variant_row.id = stock_row.variant_id
    join public.vehicle_models model_row
      on model_row.organization_id = stock_row.organization_id
     and model_row.id = variant_row.model_id$o$;
  a1_new text := $n$      branch_row.name as branch_name,
      brand_row.name as brand_name,
      model_row.name as model_name,
      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id
    from public.stock_units stock_row
    join public.branches branch_row
      on branch_row.organization_id = stock_row.organization_id
     and branch_row.id = stock_row.branch_id
     and branch_row.deleted_at is null
    join public.vehicle_variants variant_row
      on variant_row.organization_id = stock_row.organization_id
     and variant_row.id = stock_row.variant_id
    join public.vehicle_models model_row
      on model_row.organization_id = stock_row.organization_id
     and model_row.id = variant_row.model_id
    join public.vehicle_brands brand_row
      on brand_row.organization_id = stock_row.organization_id
     and brand_row.id = model_row.brand_id$n$;
  a2_old text := $o$  ), model_rows as (
    select
      scoped_row.model_name as name,
      count(*) filter (where scoped_row.status <> 'DELIVERED')::integer as value
    from scoped_units scoped_row
    group by scoped_row.model_name
    having count(*) filter (where scoped_row.status <> 'DELIVERED') > 0
    order by value desc, scoped_row.model_name
    limit 8
  ),$o$;
  a2_new text := $n$  ), model_rows as (
    select
      scoped_row.model_name as name,
      min(scoped_row.brand_name) as brand_name,
      max(scoped_row.cover_image_id::text)::uuid as cover_image_id,
      count(*) filter (where scoped_row.status <> 'DELIVERED')::integer as value,
      count(*) filter (where scoped_row.status = 'AVAILABLE')::integer as available,
      count(*) filter (where scoped_row.status in ('RESERVED', 'ALLOCATED', 'READY_FOR_DELIVERY'))::integer as allocated,
      count(*) filter (where scoped_row.status in ('INCOMING', 'IN_TRANSIT', 'HOLD'))::integer as pipeline
    from scoped_units scoped_row
    group by scoped_row.model_name
    having count(*) filter (where scoped_row.status <> 'DELIVERED') > 0
    order by value desc, scoped_row.model_name
    limit 8
  ),$n$;
  a3_old text := $o$    'model_distribution', coalesce((
      select jsonb_agg(
        jsonb_build_object('name', model_row.name, 'value', model_row.value)
        order by model_row.value desc, model_row.name
      ) from model_rows model_row
    ), '[]'::jsonb),$o$;
  a3_new text := $n$    'model_distribution', coalesce((
      select jsonb_agg(
        jsonb_build_object('name', model_row.name, 'value', model_row.value)
        order by model_row.value desc, model_row.name
      ) from model_rows model_row
    ), '[]'::jsonb),
    'model_showcase', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'name', model_row.name,
          'brand_name', model_row.brand_name,
          'total', model_row.value,
          'available', model_row.available,
          'allocated', model_row.allocated,
          'pipeline', model_row.pipeline,
          'cover_image_id', model_row.cover_image_id
        ) order by model_row.value desc, model_row.name
      ) from model_rows model_row
    ), '[]'::jsonb),
    'pipeline_breakdown', jsonb_build_array(
      jsonb_build_object('name', 'Available', 'value', count(*) filter (where scoped_row.status = 'AVAILABLE')),
      jsonb_build_object('name', 'Allocated', 'value', count(*) filter (where scoped_row.status in ('RESERVED', 'ALLOCATED'))),
      jsonb_build_object('name', 'Ready', 'value', count(*) filter (where scoped_row.status = 'READY_FOR_DELIVERY')),
      jsonb_build_object('name', 'Incoming', 'value', count(*) filter (where scoped_row.status = 'INCOMING')),
      jsonb_build_object('name', 'In transit', 'value', count(*) filter (where scoped_row.status = 'IN_TRANSIT')),
      jsonb_build_object('name', 'On hold', 'value', count(*) filter (where scoped_row.status = 'HOLD'))
    ),$n$;
begin
  if position('model_showcase' in definition) > 0 then
    return;
  end if;
  if position(a1_old in definition) = 0 or position(a2_old in definition) = 0 or position(a3_old in definition) = 0 then
    raise exception 'get_inventory_dashboard anchor not found';
  end if;
  definition := replace(definition, a1_old, a1_new);
  definition := replace(definition, a2_old, a2_new);
  definition := replace(definition, a3_old, a3_new);
  execute definition;
end;
$patch$;

-- Patch get_inventory_dashboard_insights to carry cover_image_id & photo_object_file_id.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_inventory_dashboard_insights(uuid)'::regprocedure);
  u_old text := $o$      model_row.name || ' ' || variant_row.name as vehicle,
      coalesce(variant_row.ex_showroom_price, 0) as price
    from public.stock_units unit_row$o$;
  u_new text := $n$      model_row.name || ' ' || variant_row.name as vehicle,
      coalesce(variant_row.ex_showroom_price, 0) as price,
      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
      unit_row.photo_object_file_id
    from public.stock_units unit_row$n$;
  w_old text := $o$      model_row.name || ' ' || variant_row.name as vehicle,
      greatest(0, today - timezone('Asia/Kolkata', booking_row.created_at)::date) as days_waiting,$o$;
  w_new text := $n$      model_row.name || ' ' || variant_row.name as vehicle,
      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
      greatest(0, today - timezone('Asia/Kolkata', booking_row.created_at)::date) as days_waiting,$n$;
  ws_old text := $o$          waiting_matched.free_here, waiting_matched.free_elsewhere, waiting_matched.on_the_way,
          waiting_matched.days_to_delivery as sort_due$o$;
  ws_new text := $n$          waiting_matched.free_here, waiting_matched.free_elsewhere, waiting_matched.on_the_way,
          waiting_matched.cover_image_id,
          waiting_matched.days_to_delivery as sort_due$n$;
  old_old text := $o$          'color', old.color, 'status', old.status, 'days', old.days_in_stock, 'price', old.price,
          'branch', (select name from all_branches where all_branches.id = old.branch_id))$o$;
  old_new text := $n$          'color', old.color, 'status', old.status, 'days', old.days_in_stock, 'price', old.price,
          'cover_image_id', old.cover_image_id, 'photo_object_file_id', old.photo_object_file_id,
          'branch', (select name from all_branches where all_branches.id = old.branch_id))$n$;
  inc_old text := $o$        select jsonb_agg(jsonb_build_object('id', unit.id, 'vin', unit.vin, 'vehicle', unit.vehicle,
          'color', unit.color, 'since', unit.created_at,
          'branch', (select name from all_branches where all_branches.id = unit.branch_id))$o$;
  inc_new text := $n$        select jsonb_agg(jsonb_build_object('id', unit.id, 'vin', unit.vin, 'vehicle', unit.vehicle,
          'color', unit.color, 'since', unit.created_at,
          'cover_image_id', unit.cover_image_id, 'photo_object_file_id', unit.photo_object_file_id,
          'branch', (select name from all_branches where all_branches.id = unit.branch_id))$n$;
  tr_old text := $o$        select jsonb_agg(jsonb_build_object('id', unit.id, 'vin', unit.vin, 'vehicle', unit.vehicle,
          'color', unit.color,
          'from_branch', (select name from all_branches where all_branches.id = last_moves.from_branch_id),$o$;
  tr_new text := $n$        select jsonb_agg(jsonb_build_object('id', unit.id, 'vin', unit.vin, 'vehicle', unit.vehicle,
          'color', unit.color,
          'cover_image_id', unit.cover_image_id, 'photo_object_file_id', unit.photo_object_file_id,
          'from_branch', (select name from all_branches where all_branches.id = last_moves.from_branch_id),$n$;
  hold_old text := $o$        select jsonb_agg(jsonb_build_object('id', unit.id, 'vin', unit.vin, 'vehicle', unit.vehicle,
          'color', unit.color, 'since', unit.updated_at,
          'branch', (select name from all_branches where all_branches.id = unit.branch_id))$o$;
  hold_new text := $n$        select jsonb_agg(jsonb_build_object('id', unit.id, 'vin', unit.vin, 'vehicle', unit.vehicle,
          'color', unit.color, 'since', unit.updated_at,
          'cover_image_id', unit.cover_image_id, 'photo_object_file_id', unit.photo_object_file_id,
          'branch', (select name from all_branches where all_branches.id = unit.branch_id))$n$;
begin
  if position('cover_image_id' in definition) > 0 then
    return;
  end if;
  if position(u_old in definition) = 0 or position(w_old in definition) = 0
     or position(ws_old in definition) = 0 or position(old_old in definition) = 0
     or position(inc_old in definition) = 0 or position(tr_old in definition) = 0
     or position(hold_old in definition) = 0 then
    raise exception 'get_inventory_dashboard_insights anchor not found';
  end if;
  definition := replace(definition, u_old, u_new);
  definition := replace(definition, w_old, w_new);
  definition := replace(definition, ws_old, ws_new);
  definition := replace(definition, old_old, old_new);
  definition := replace(definition, inc_old, inc_new);
  definition := replace(definition, tr_old, tr_new);
  definition := replace(definition, hold_old, hold_new);
  execute definition;
end;
$patch$;

-- Patch get_stock_unit_page to return cover_image_id & photo_object_file_id.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_stock_unit_page(text, integer, integer, text, uuid, text, text)'::regprocedure
  );
  s_old text := $o$      branch_row.name as branch_name,
      brand_row.name as brand_name,
      model_row.name as model_name,
      variant_row.name as variant_name$o$;
  s_new text := $n$      branch_row.name as branch_name,
      brand_row.name as brand_name,
      model_row.name as model_name,
      variant_row.name as variant_name,
      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
      stock_row.photo_object_file_id$n$;
  p_old text := $o$          'booking_id', page_row.booking_id,
          'booking_number', page_row.booking_number$o$;
  p_new text := $n$          'booking_id', page_row.booking_id,
          'booking_number', page_row.booking_number,
          'cover_image_id', page_row.cover_image_id,
          'photo_object_file_id', page_row.photo_object_file_id$n$;
begin
  if position('photo_object_file_id' in definition) > 0 then
    return;
  end if;
  if position(s_old in definition) = 0 or position(p_old in definition) = 0 then
    raise exception 'get_stock_unit_page anchor not found';
  end if;
  definition := replace(definition, s_old, s_new);
  definition := replace(definition, p_old, p_new);
  execute definition;
end;
$patch$;

-- Patch get_stock_unit_detail to return cover_image_id & photo_object_file_id.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_stock_unit_detail(uuid)'::regprocedure);
  d_old text := $o$    'model_name', model_row.name,
    'variant_name', variant_row.name,$o$;
  d_new text := $n$    'model_name', model_row.name,
    'variant_name', variant_row.name,
    'cover_image_id', app_private.vehicle_cover_image_id(model_row.catalog_entry_id),
    'photo_object_file_id', stock_record.photo_object_file_id,$n$;
begin
  if position('photo_object_file_id' in definition) > 0 then
    return;
  end if;
  if position(d_old in definition) = 0 then
    raise exception 'get_stock_unit_detail anchor not found';
  end if;
  execute replace(definition, d_old, d_new);
end;
$patch$;

-- Patch get_stock_allocation_page and get_stock_movement_page to return cover_image_id & photo_object_file_id.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_stock_allocation_page(text, integer, integer, text, uuid, text)'::regprocedure
  );
  a_old text := $o$      variant_row.name as variant_name,
      booking_row.booking_number,
      actor_row.full_name as allocated_by_name$o$;
  a_new text := $n$      variant_row.name as variant_name,
      booking_row.booking_number,
      actor_row.full_name as allocated_by_name,
      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
      stock_row.photo_object_file_id$n$;
begin
  if position('photo_object_file_id' in definition) > 0 then
    return;
  end if;
  if position(a_old in definition) = 0 then
    raise exception 'get_stock_allocation_page anchor not found';
  end if;
  execute replace(definition, a_old, a_new);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_stock_movement_page(text, integer, integer, text, uuid, text)'::regprocedure
  );
  m_old text := $o$      from_branch_row.name as from_branch_name,
      to_branch_row.name as to_branch_name,
      actor_row.full_name as moved_by_name$o$;
  m_new text := $n$      from_branch_row.name as from_branch_name,
      to_branch_row.name as to_branch_name,
      actor_row.full_name as moved_by_name,
      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
      stock_row.photo_object_file_id$n$;
begin
  if position('photo_object_file_id' in definition) > 0 then
    return;
  end if;
  if position(m_old in definition) = 0 then
    raise exception 'get_stock_movement_page anchor not found';
  end if;
  execute replace(definition, m_old, m_new);
end;
$patch$;

-- Patch stock check RPCs (both legacy and sales-consultant) to return cover_image_id.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_stock_check_page_v2_legacy(text, integer, integer, text, uuid, text, text, text, text, text, text, text)'::regprocedure
  );
  c_old text := $o$      branch_row.name as branch_name,
      brand_row.name as brand_name,
      model_row.name as model_name,
      variant_row.name as variant_name,$o$;
  c_new text := $n$      branch_row.name as branch_name,
      brand_row.name as brand_name,
      model_row.name as model_name,
      variant_row.name as variant_name,
      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,$n$;
  g_old text := $o$      scoped_row.model_name,
      scoped_row.variant_name,
      scoped_row.color,$o$;
  g_new text := $n$      scoped_row.model_name,
      scoped_row.variant_name,
      max(scoped_row.cover_image_id::text)::uuid as cover_image_id,
      scoped_row.color,$n$;
  j_old text := $o$          'model_name', page_row.model_name,
          'variant_name', page_row.variant_name,
          'color', page_row.color,$o$;
  j_new text := $n$          'model_name', page_row.model_name,
          'variant_name', page_row.variant_name,
          'cover_image_id', page_row.cover_image_id,
          'color', page_row.color,$n$;
begin
  if position('cover_image_id' in definition) > 0 then
    return;
  end if;
  if position(c_old in definition) = 0 or position(g_old in definition) = 0 or position(j_old in definition) = 0 then
    raise exception 'get_stock_check_page_v2_legacy anchor not found';
  end if;
  definition := replace(definition, c_old, c_new);
  definition := replace(definition, g_old, g_new);
  definition := replace(definition, j_old, j_new);
  execute definition;
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef(
    'app_private.get_sales_consultant_stock_check_page(uuid, uuid[], text, integer, integer, text, uuid, text, text, text, text, text, text, text)'::regprocedure
  );
  c_old text := $o$      brand_row.name as brand_name,
      model_row.name as model_name,
      variant_row.name as variant_name,
      grouped_row.color,$o$;
  c_new text := $n$      brand_row.name as brand_name,
      model_row.name as model_name,
      variant_row.name as variant_name,
      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
      grouped_row.color,$n$;
  j_old text := $o$        'model_name', page_row.model_name,
        'variant_name', page_row.variant_name,
        'color', page_row.color,$o$;
  j_new text := $n$        'model_name', page_row.model_name,
        'variant_name', page_row.variant_name,
        'cover_image_id', page_row.cover_image_id,
        'color', page_row.color,$n$;
begin
  if position('cover_image_id' in definition) > 0 then
    return;
  end if;
  if position(c_old in definition) = 0 or position(j_old in definition) = 0 then
    raise exception 'get_sales_consultant_stock_check_page anchor not found';
  end if;
  definition := replace(definition, c_old, c_new);
  definition := replace(definition, j_old, j_new);
  execute definition;
end;
$patch$;

-- Patch Test Drive vehicle options and workspace RPCs to return cover_image_id & photo_object_file_id.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_test_drive_vehicle_options(uuid, text, integer)'::regprocedure
  );
  t_old text := $o$      brand_row.name as brand_name,
      model_row.name as model_name,
      variant_row.name as variant_name,
      stock_row.received_at$o$;
  t_new text := $n$      brand_row.name as brand_name,
      model_row.name as model_name,
      variant_row.name as variant_name,
      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
      stock_row.photo_object_file_id,
      stock_row.received_at$n$;
begin
  if position('photo_object_file_id' in definition) > 0 then
    return;
  end if;
  if position(t_old in definition) = 0 then
    raise exception 'get_test_drive_vehicle_options anchor not found';
  end if;
  execute replace(definition, t_old, t_new);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_test_drive_workspace_page_legacy(text, text, text, date, date, integer, integer, text, text)'::regprocedure
  );
  t_old text := $o$      brand_row.name as brand_name,
      model_row.name as model_name,
      variant_row.name as variant_name,
      stock_row.vin,$o$;
  t_new text := $n$      brand_row.name as brand_name,
      model_row.name as model_name,
      variant_row.name as variant_name,
      app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
      stock_row.photo_object_file_id,
      stock_row.vin,$n$;
begin
  if position('photo_object_file_id' in definition) > 0 then
    return;
  end if;
  if position(t_old in definition) = 0 then
    raise exception 'get_test_drive_workspace_page_legacy anchor not found';
  end if;
  execute replace(definition, t_old, t_new);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef(
    'app_private.get_sales_consultant_test_drive_workspace_page(uuid, uuid, uuid[], boolean, boolean, text, text, text, date, date, integer, integer, text, text)'::regprocedure
  );
  t_old text := $o$        brand_row.name as brand_name,
        model_row.name as model_name,
        variant_row.name as variant_name,
        stock_row.vin,$o$;
  t_new text := $n$        brand_row.name as brand_name,
        model_row.name as model_name,
        variant_row.name as variant_name,
        app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
        stock_row.photo_object_file_id,
        stock_row.vin,$n$;
begin
  if position('photo_object_file_id' in definition) > 0 then
    return;
  end if;
  if position(t_old in definition) = 0 then
    raise exception 'get_sales_consultant_test_drive_workspace_page anchor not found';
  end if;
  execute replace(definition, t_old, t_new);
end;
$patch$;

-- Bump cached inventory dashboards so new model_showcase and pipeline_breakdown fields populate.
update public.workspace_cache_versions
set version = version + 1,
    updated_at = now()
where resource_key = 'inventory-dashboard';
