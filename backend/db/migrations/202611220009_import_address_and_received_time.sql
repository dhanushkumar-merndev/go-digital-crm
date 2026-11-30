-- Two fixes to the import functions from 202611220007:
--   * customer_addresses.address is jsonb ({line1, city, ...}); the import wrote plain text.
--     It now stores {"line1": <address>, "city": <city>, "postal_code": <pin>}.
--   * create_stock_unit requires a received time for an AVAILABLE vehicle. A spreadsheet row
--     that leaves it blank is stock already in the yard, so it defaults to the import time.

do $patch$
declare
  definition text := pg_get_functiondef('public.import_customers(jsonb, boolean)'::regprocedure);
  anchor constant text := 'values (org, new_id, ''HOME'', address_value);';
begin
  if position(anchor in definition) = 0 then
    raise exception 'import_customers address anchor not found';
  end if;
  execute replace(definition, anchor,
    'values (org, new_id, ''HOME'', jsonb_strip_nulls(jsonb_build_object(' ||
    '''line1'', address_value, ' ||
    '''city'', nullif(btrim(coalesce(row_item ->> ''city'', '''')), ''''), ' ||
    '''postal_code'', nullif(btrim(coalesce(row_item ->> ''pin'', '''')), ''''))));');

  definition := pg_get_functiondef('public.import_stock_units(uuid, jsonb, boolean)'::regprocedure);
  if position('''received_at'', '''')), '''') is null then null' in definition) = 0 then
    raise exception 'import_stock_units received anchor not found';
  end if;
  execute replace(definition,
    '''received_at'', '''')), '''') is null then null',
    '''received_at'', '''')), '''') is null then now()');
end;
$patch$;
