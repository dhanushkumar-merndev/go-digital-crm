-- Inventory dashboard: a car with a scheduled or active test drive cannot be allocated
-- (protect_test_drive_stock_allocation refuses it), so it is not "free" for a waiting booking.
-- Such cars now read as status TEST_DRIVE inside the dashboard and are left out of every
-- free / can-allocate count. Patched from the live definition.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_inventory_dashboard_insights(uuid)'::regprocedure);
  old_text text := $o$    select unit_row.id, unit_row.branch_id, unit_row.variant_id, unit_row.vin, unit_row.color,
      unit_row.status, unit_row.updated_at,$o$;
  new_text text := $n$    select unit_row.id, unit_row.branch_id, unit_row.variant_id, unit_row.vin, unit_row.color,
      case when unit_row.status = 'AVAILABLE' and exists (
        select 1 from public.test_drive_appointments appointment_row
        where appointment_row.organization_id = unit_row.organization_id
          and appointment_row.stock_unit_id = unit_row.id
          and appointment_row.status in ('SCHEDULED', 'ACTIVE')
      ) then 'TEST_DRIVE' else unit_row.status end as status,
      unit_row.updated_at,$n$;
begin
  if position('then ''TEST_DRIVE'' else unit_row.status end as status' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_inventory_dashboard_insights anchor not found: test-drive rule not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
