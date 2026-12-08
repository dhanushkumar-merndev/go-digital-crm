-- get_test_drive_fleet_page: service_due was NULL (not false) for a car with no service date or km.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_test_drive_fleet_page(text, uuid, text, integer, integer)'::regprocedure);
  old_text text := $o$      (fleet_row.next_service_date < current_date + 14
        or (fleet_row.next_service_km is not null and fleet_row.odometer_km >= fleet_row.next_service_km - 500)) as service_due,$o$;
  new_text text := $n$      coalesce(fleet_row.next_service_date < current_date + 14
        or (fleet_row.next_service_km is not null and fleet_row.odometer_km >= fleet_row.next_service_km - 500), false) as service_due,$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_test_drive_fleet_page anchor not found';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
