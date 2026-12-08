-- Inventory dashboard: flag catalog variants that share a name ("Nexon EV Empowered+ 45" twice).
-- Bookings and stock can point at different copies, so the page shows "65 waiting, 0 free"
-- next to "9 free, nobody waiting" for what looks like one car. The catalog owner merges them.
-- Patched from the live definition.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_inventory_dashboard_insights(uuid)'::regprocedure);
  old_text text := $o$    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name) from all_branches), '[]'::jsonb)$o$;
  new_text text := $n$    'duplicate_variants', coalesce((
      select jsonb_agg(jsonb_build_object('vehicle', dup.vehicle, 'copies', dup.copies,
        'free', dup.free, 'waiting', dup.waiting) order by dup.vehicle)
      from (
        select model_row.name || ' ' || variant_row.name as vehicle, count(*) as copies,
          (select count(*) from units where units.status = 'AVAILABLE'
             and units.variant_id = any(array_agg(variant_row.id))) as free,
          (select count(*) from waiting where waiting.variant_id = any(array_agg(variant_row.id))) as waiting
        from public.vehicle_variants variant_row
        join public.vehicle_models model_row on model_row.id = variant_row.model_id
        where variant_row.organization_id = current_organization_id and variant_row.active
        group by model_row.name || ' ' || variant_row.name, lower(model_row.name || ' ' || variant_row.name)
        having count(*) > 1
      ) dup
    ), '[]'::jsonb),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name) from all_branches), '[]'::jsonb)$n$;
begin
  if position('duplicate_variants' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_inventory_dashboard_insights anchor not found: duplicate variants not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
