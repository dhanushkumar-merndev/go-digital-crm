-- Merge duplicate active vehicle variants that share the same normalized
-- "model name + variant name" within an organization (e.g. "Nexon EV Empowered+ 45"
-- created once under "Tata" with pricing and once under "Tata Motors" without).
-- Keeps the priced / higher-usage canonical variant, moves stock_units before bookings
-- so allocation sync triggers do not raise spurious REPLACE_CAR requests, deduplicates
-- branch_model_targets, and deactivates empty duplicate variant/model/brand rows.

do $merge$
declare
  grp record;
  dup record;
  keep_variant public.vehicle_variants%rowtype;
  keep_model public.vehicle_models%rowtype;
  moved_units integer;
  moved_orders integer;
  moved_bookings integer;
begin
  for grp in
    select
      vv.organization_id,
      lower(btrim(vm.name || ' ' || vv.name)) as norm_name
    from public.vehicle_variants vv
    join public.vehicle_models vm on vm.id = vv.model_id
    where vv.active
    group by 1, 2
    having count(*) > 1
  loop
    select
      vv.id as variant_id,
      vv.model_id,
      vm.brand_id
    into dup
    from public.vehicle_variants vv
    join public.vehicle_models vm on vm.id = vv.model_id
    where vv.organization_id = grp.organization_id
      and vv.active
      and lower(btrim(vm.name || ' ' || vv.name)) = grp.norm_name
    order by
      (vv.ex_showroom_price is not null) desc,
      (
        (select count(*) from public.bookings b where b.variant_id = vv.id and b.deleted_at is null)
        + (select count(*) from public.stock_units su where su.variant_id = vv.id and su.deleted_at is null)
        + (select count(*) from public.stock_orders so where so.variant_id = vv.id)
      ) desc,
      vv.created_at asc,
      vv.id asc
    limit 1;

    select * into keep_variant from public.vehicle_variants where id = dup.variant_id for update;
    select * into keep_model from public.vehicle_models where id = dup.model_id for update;

    for dup in
      select vv.*, vm.brand_id as dup_brand_id, vm.catalog_entry_id as dup_catalog_entry_id
      from public.vehicle_variants vv
      join public.vehicle_models vm on vm.id = vv.model_id
      where vv.organization_id = grp.organization_id
        and vv.active
        and lower(btrim(vm.name || ' ' || vv.name)) = grp.norm_name
        and vv.id <> keep_variant.id
      order by vv.created_at asc, vv.id asc
    loop
      -- 1. Preserve pricing and catalog linkage on the surviving variant/model.
      update public.vehicle_variants
         set ex_showroom_price = coalesce(ex_showroom_price, dup.ex_showroom_price),
             insurance_amount = coalesce(insurance_amount, dup.insurance_amount),
             registration_amount = coalesce(registration_amount, dup.registration_amount),
             catalog_variant_id = coalesce(catalog_variant_id, dup.catalog_variant_id)
       where id = keep_variant.id;

      if keep_model.catalog_entry_id is null and dup.dup_catalog_entry_id is not null then
        update public.vehicle_models
           set catalog_entry_id = dup.dup_catalog_entry_id
         where id = keep_model.id;
      end if;

      -- 2. Reassign stock_units first so allocated units match the new booking variant_id
      -- before the booking trigger runs.
      update public.stock_units
         set variant_id = keep_variant.id
       where organization_id = grp.organization_id
         and variant_id = dup.id;
      get diagnostics moved_units = row_count;

      update public.stock_orders
         set variant_id = keep_variant.id
       where organization_id = grp.organization_id
         and variant_id = dup.id;
      get diagnostics moved_orders = row_count;

      update public.bookings
         set variant_id = keep_variant.id
       where organization_id = grp.organization_id
         and variant_id = dup.id;
      get diagnostics moved_bookings = row_count;

      -- 3. Merge branch_model_targets cleanly if duplicate sits on another model row.
      if dup.model_id <> keep_model.id then
        update public.branch_model_targets keep_t
           set target_units = greatest(keep_t.target_units, dup_t.target_units),
               updated_at = now()
          from public.branch_model_targets dup_t
         where keep_t.organization_id = grp.organization_id
           and dup_t.organization_id = grp.organization_id
           and keep_t.branch_id = dup_t.branch_id
           and keep_t.month = dup_t.month
           and keep_t.model_id = keep_model.id
           and dup_t.model_id = dup.model_id;

        delete from public.branch_model_targets dup_t
         using public.branch_model_targets keep_t
         where dup_t.organization_id = grp.organization_id
           and keep_t.organization_id = grp.organization_id
           and dup_t.branch_id = keep_t.branch_id
           and dup_t.month = keep_t.month
           and dup_t.model_id = dup.model_id
           and keep_t.model_id = keep_model.id;

        update public.branch_model_targets
           set model_id = keep_model.id
         where organization_id = grp.organization_id
           and model_id = dup.model_id;
      end if;

      -- 4. Soft-disable the redundant variant copy (and orphaned duplicate model/brand).
      update public.vehicle_variants
         set active = false
       where id = dup.id;

      if dup.model_id <> keep_model.id
         and not exists (
           select 1 from public.vehicle_variants other_v
           where other_v.model_id = dup.model_id and other_v.active
         )
      then
        update public.vehicle_models set active = false where id = dup.model_id;
      end if;

      if dup.dup_brand_id <> keep_model.brand_id
         and not exists (
           select 1 from public.vehicle_models other_m
           where other_m.brand_id = dup.dup_brand_id and other_m.active
         )
      then
        update public.vehicle_brands set active = false where id = dup.dup_brand_id;
      end if;

      insert into public.audit_logs (
        organization_id,
        actor_id,
        action,
        resource_type,
        resource_id,
        metadata
      )
      values (
        grp.organization_id,
        null,
        'master_data.duplicate_variants_merged',
        'vehicle_variants',
        keep_variant.id::text,
        jsonb_build_object(
          'kept_variant_id', keep_variant.id,
          'merged_variant_id', dup.id,
          'kept_model_id', keep_model.id,
          'merged_model_id', dup.model_id,
          'moved_stock_units', moved_units,
          'moved_stock_orders', moved_orders,
          'moved_bookings', moved_bookings
        )
      );
    end loop;
  end loop;
end;
$merge$;

