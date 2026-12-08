-- Patch public.get_booking_allocation_candidates(uuid) to expose vehicle cover_image_id
-- on both the booking header and each candidate stock unit, plus photo_object_file_id
-- on candidates so the Pick a car allocation dialog can show real unit/catalog photos.
-- Patches the live function via pg_get_functiondef so sibling logic (stock_class = 'SALE',
-- test-drive exclusion, ranking) is preserved cleanly.

do $patch$
declare
  definition text;
  booking_anchor text := $anchor$        'vehicle', (select model_row.name || ' ' || variant_row.name
                    from public.vehicle_variants variant_row
                    join public.vehicle_models model_row on model_row.id = variant_row.model_id
                    where variant_row.id = booking_record.variant_id),$anchor$;
  booking_replacement text := $repl$        'vehicle', (select model_row.name || ' ' || variant_row.name
                    from public.vehicle_variants variant_row
                    join public.vehicle_models model_row on model_row.id = variant_row.model_id
                    where variant_row.id = booking_record.variant_id),
        'cover_image_id', (select app_private.vehicle_cover_image_id(model_row.catalog_entry_id)
                           from public.vehicle_variants variant_row
                           join public.vehicle_models model_row on model_row.id = variant_row.model_id
                           where variant_row.id = booking_record.variant_id),$repl$;
  candidate_select_anchor text := $anchor$        select unit_row.id, unit_row.vin, unit_row.color, unit_row.version, unit_row.branch_id,
          branch_row.name as branch_name,$anchor$;
  candidate_select_replacement text := $repl$        select unit_row.id, unit_row.vin, unit_row.color, unit_row.version, unit_row.branch_id,
          unit_row.photo_object_file_id,
          app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
          branch_row.name as branch_name,$repl$;
  candidate_from_anchor text := $anchor$        from public.stock_units unit_row
        join public.branches branch_row on branch_row.id = unit_row.branch_id and branch_row.deleted_at is null$anchor$;
  candidate_from_replacement text := $repl$        from public.stock_units unit_row
        join public.branches branch_row on branch_row.id = unit_row.branch_id and branch_row.deleted_at is null
        left join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
        left join public.vehicle_models model_row on model_row.id = variant_row.model_id$repl$;
begin
  select pg_get_functiondef('public.get_booking_allocation_candidates(uuid)'::regprocedure) into definition;
  if position('photo_object_file_id' in definition) > 0 then
    return;
  end if;
  if position(booking_anchor in definition) = 0 then
    raise exception 'Expected booking anchor not found in public.get_booking_allocation_candidates(uuid)';
  end if;
  if position(candidate_select_anchor in definition) = 0 then
    raise exception 'Expected candidate select anchor not found in public.get_booking_allocation_candidates(uuid)';
  end if;
  if position(candidate_from_anchor in definition) = 0 then
    raise exception 'Expected candidate from anchor not found in public.get_booking_allocation_candidates(uuid)';
  end if;

  definition := replace(definition, booking_anchor, booking_replacement);
  definition := replace(definition, candidate_select_anchor, candidate_select_replacement);
  definition := replace(definition, candidate_from_anchor, candidate_from_replacement);
  execute definition;
end;
$patch$;

