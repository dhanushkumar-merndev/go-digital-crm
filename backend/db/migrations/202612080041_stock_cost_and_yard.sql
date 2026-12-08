-- Two prices, a yard location and a key location for sales cars (owner decision 2026-12-08).
--   stock_units.purchase_cost   what the dealer paid for this car. Shown only to people who can
--                               update inventory (Inventory Manager / Executive, Client Admin,
--                               Business Owner ...): everyone else gets null.
--   vehicle_variants.ex_showroom_price stays the selling price that quotations auto-fill; the
--                               Inventory Manager may fill it from intake when it is missing
--                               (set_variant_selling_price), the admin price list still edits it.
--   stock_units.yard_location / key_location  where the car is parked and where its key is.
-- The booking already keeps the accepted quotation's price (bookings.total_value), so the car
-- detail can show booking price and margin (booking price - cost) to the manager and to
-- organization-wide roles. Ageing values and the dashboard stock value use the cost, falling
-- back to the selling price when no cost is recorded.

alter table public.stock_units
  add column if not exists purchase_cost numeric(12, 2),
  add column if not exists yard_location text,
  add column if not exists key_location text;
do $constraints$
begin
  if not exists (select 1 from pg_constraint where conname = 'stock_units_purchase_cost_check') then
    alter table public.stock_units add constraint stock_units_purchase_cost_check
      check (purchase_cost is null or purchase_cost >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'stock_units_yard_text_check') then
    alter table public.stock_units add constraint stock_units_yard_text_check
      check ((yard_location is null or char_length(yard_location) <= 80)
             and (key_location is null or char_length(key_location) <= 80));
  end if;
end;
$constraints$;

create or replace function app_private.can_see_stock_cost(target_organization uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.has_permission(target_organization, 'inventory.update');
$$;
revoke all on function app_private.can_see_stock_cost(uuid) from public, anon;
grant execute on function app_private.can_see_stock_cost(uuid) to authenticated;

create or replace function public.set_stock_unit_details(
  target_stock_unit_id uuid,
  expected_version bigint,
  target_purchase_cost numeric,
  target_yard_location text,
  target_key_location text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  unit_row public.stock_units%rowtype;
begin
  select * into unit_row from public.stock_units where id = target_stock_unit_id and deleted_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'STOCK_UNIT_NOT_FOUND';
  end if;
  if not app_private.has_permission(unit_row.organization_id, 'inventory.update')
     or not app_private.can_access_branch(unit_row.organization_id, unit_row.branch_id) then
    raise exception using errcode = '42501', message = 'INVENTORY_UPDATE_PERMISSION_REQUIRED';
  end if;
  if unit_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'STOCK_VERSION_CONFLICT';
  end if;
  if target_purchase_cost is not null and (target_purchase_cost < 0 or target_purchase_cost > 99999999) then
    raise exception using errcode = '22023', message = 'INVALID_PURCHASE_COST';
  end if;
  if char_length(coalesce(target_yard_location, '')) > 80 or char_length(coalesce(target_key_location, '')) > 80 then
    raise exception using errcode = '22023', message = 'INVALID_YARD_LOCATION';
  end if;
  update public.stock_units
  set purchase_cost = target_purchase_cost,
      yard_location = nullif(btrim(coalesce(target_yard_location, '')), ''),
      key_location = nullif(btrim(coalesce(target_key_location, '')), ''),
      updated_by = auth.uid(), updated_at = now(), version = version + 1
  where id = unit_row.id
  returning * into unit_row;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (unit_row.organization_id, auth.uid(), 'inventory.stock_details_set', 'stock_unit', unit_row.id::text,
          unit_row.branch_id, jsonb_build_object('vin', unit_row.vin, 'purchase_cost', unit_row.purchase_cost,
            'yard_location', unit_row.yard_location, 'key_location', unit_row.key_location));
  return jsonb_build_object('id', unit_row.id, 'version', unit_row.version);
end;
$$;
revoke all on function public.set_stock_unit_details(uuid, bigint, numeric, text, text) from public, anon;
grant execute on function public.set_stock_unit_details(uuid, bigint, numeric, text, text) to authenticated;

create or replace function public.set_variant_selling_price(target_variant_id uuid, target_price numeric)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.update');
  variant_row public.vehicle_variants%rowtype;
begin
  if not app_private.is_inventory_lead(organization) then
    raise exception using errcode = '42501', message = 'INVENTORY_LEAD_REQUIRED';
  end if;
  if target_price is null or target_price <= 0 or target_price > 99999999 then
    raise exception using errcode = '22023', message = 'INVALID_SELLING_PRICE';
  end if;
  select * into variant_row from public.vehicle_variants
  where id = target_variant_id and organization_id = organization for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'VARIANT_NOT_FOUND';
  end if;
  if variant_row.ex_showroom_price is not null then
    raise exception using errcode = '22023', message = 'VARIANT_PRICE_ALREADY_SET';
  end if;
  update public.vehicle_variants set ex_showroom_price = target_price where id = variant_row.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'inventory.variant_price_set', 'vehicle_variant', variant_row.id::text,
          jsonb_build_object('variant', variant_row.name, 'ex_showroom_price', target_price));
  return jsonb_build_object('id', variant_row.id, 'ex_showroom_price', target_price);
end;
$$;
revoke all on function public.set_variant_selling_price(uuid, numeric) from public, anon;
grant execute on function public.set_variant_selling_price(uuid, numeric) to authenticated;

do $migration$
declare
  definition text;
  edits text[][];
  edit text[];
  target text;
begin
  -- Car list: cost (when allowed), yard and key; yard is searchable.
  definition := pg_get_functiondef('public.get_stock_unit_page(text, integer, integer, text, uuid, text, text, date, date)'::regprocedure);
  if position('yard_location' in definition) = 0 then
    edits := array[
      array[$o$      stock_row.photo_object_file_id,
      stock_row.hold_reason,$o$,
            $n$      stock_row.photo_object_file_id,
      stock_row.hold_reason,
      case when app_private.can_see_stock_cost(stock_row.organization_id) then stock_row.purchase_cost end as purchase_cost,
      stock_row.yard_location,
      stock_row.key_location,$n$],
      array[$o$        or lower(coalesce(scoped_row.color, '')) like '%' || normalized_search || '%'$o$,
            $n$        or lower(coalesce(scoped_row.color, '')) like '%' || normalized_search || '%'
        or lower(coalesce(scoped_row.yard_location, '')) like '%' || normalized_search || '%'$n$],
      array[$o$          'hold_reason', page_row.hold_reason,$o$,
            $n$          'hold_reason', page_row.hold_reason,
          'purchase_cost', page_row.purchase_cost,
          'yard_location', page_row.yard_location,
          'key_location', page_row.key_location,$n$]
    ];
    foreach edit slice 1 in array edits loop
      if position(edit[1] in definition) = 0 then
        raise exception 'get_stock_unit_page anchor not found: %', left(edit[1], 60);
      end if;
      definition := replace(definition, edit[1], edit[2]);
    end loop;
    execute definition;
  end if;

  -- Car detail: cost, yard, key, selling price, booking price and margin.
  definition := pg_get_functiondef('public.get_stock_unit_detail(uuid)'::regprocedure);
  if position('purchase_cost' in definition) = 0 then
    target := $o$    'photo_object_file_id', stock_record.photo_object_file_id,$o$;
    if position(target in definition) = 0 then
      raise exception 'get_stock_unit_detail anchor not found';
    end if;
    definition := replace(definition, target, target || $n$
    'purchase_cost', case when app_private.can_see_stock_cost(stock_record.organization_id) then stock_record.purchase_cost end,
    'can_see_cost', app_private.can_see_stock_cost(stock_record.organization_id),
    'yard_location', stock_record.yard_location,
    'key_location', stock_record.key_location,
    'selling_price', variant_row.ex_showroom_price,
    'booking_price', (select booking_row.total_value from public.stock_allocations allocation_row
                      join public.bookings booking_row on booking_row.id = allocation_row.booking_id
                      where allocation_row.stock_unit_id = stock_record.id and allocation_row.status = 'ALLOCATED'
                      order by allocation_row.allocated_at desc limit 1),
    'can_see_margin', app_private.can_see_stock_cost(stock_record.organization_id)
      and (app_private.is_inventory_lead(stock_record.organization_id)
           or app_private.has_organization_wide_scope(stock_record.organization_id)),$n$);
    execute definition;
  end if;

  -- Ageing: value tied up from the cost, the selling price only when no cost is recorded.
  definition := pg_get_functiondef('public.get_stock_ageing_summary(uuid)'::regprocedure);
  target := $o$      coalesce(variant_row.ex_showroom_price, 0) as price,$o$;
  if position(target in definition) > 0 then
    definition := replace(definition, target,
      $n$      coalesce(unit_row.purchase_cost, variant_row.ex_showroom_price, 0) as price,$n$);
    execute definition;
  end if;

  -- Dashboard: stock value of the cars still in stock.
  definition := pg_get_functiondef('public.get_inventory_dashboard()'::regprocedure);
  if position('stock_value' in definition) = 0 then
    target := $o$      'total_stock', count(*) filter (where scoped_row.status <> 'DELIVERED'),$o$;
    if position(target in definition) = 0 then
      raise exception 'get_inventory_dashboard anchor not found';
    end if;
    definition := replace(definition, target, $n$      'stock_value', (select coalesce(sum(coalesce(value_unit.purchase_cost, value_variant.ex_showroom_price, 0)), 0)
        from public.stock_units value_unit
        join public.vehicle_variants value_variant on value_variant.id = value_unit.variant_id
        where value_unit.id in (select scoped_value.id from scoped_units scoped_value)
          and value_unit.status <> 'DELIVERED'),
      'stock_value_has_costs', exists (select 1 from public.stock_units cost_unit
        where cost_unit.id in (select scoped_cost.id from scoped_units scoped_cost)
          and cost_unit.purchase_cost is not null),
$n$ || target);
    execute definition;
  end if;

  -- Stock register report: cost and yard.
  definition := pg_get_functiondef('app_private.inventory_report_rows(public.report_exports)'::regprocedure);
  if position('purchase_cost' in definition) = 0 then
    target := $o$        'status', initcap(replace(unit_row.status, '_', ' ')), 'received', unit_row.received_at::date,$o$;
    if position(target in definition) = 0 then
      raise exception 'inventory_report_rows register anchor not found';
    end if;
    definition := replace(definition, target, target || $n$
        'purchase_cost', unit_row.purchase_cost, 'yard', unit_row.yard_location,$n$);
    execute definition;
  end if;
end;
$migration$;

-- Intake shows the variant's selling price (or offers to set it), so the options carry it.
do $variant_options$
declare
  definition text := pg_get_functiondef('public.get_inventory_variant_options(text, integer)'::regprocedure);
begin
  if position('ex_showroom_price' in definition) = 0 then
    if position($o$        || option_row.variant_name
    ) order by$o$ in definition) = 0
       or position($o$      variant_row.name as variant_name
    from public.vehicle_variants variant_row$o$ in definition) = 0 then
      raise exception 'get_inventory_variant_options anchors not found';
    end if;
    definition := replace(definition, $o$        || option_row.variant_name
    ) order by$o$, $n$        || option_row.variant_name,
      'ex_showroom_price', option_row.ex_showroom_price
    ) order by$n$);
    definition := replace(definition, $o$      variant_row.name as variant_name
    from public.vehicle_variants variant_row$o$, $n$      variant_row.name as variant_name,
      variant_row.ex_showroom_price
    from public.vehicle_variants variant_row$n$);
    execute definition;
  end if;
end;
$variant_options$;
