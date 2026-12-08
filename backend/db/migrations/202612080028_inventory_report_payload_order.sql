-- Inventory reports carry a permission in admin_report_permission, so the payload's admin branch
-- caught them first and returned no rows. Check the inventory keys before the admin branch.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_report_export_payload(uuid)'::regprocedure);
  old_text text := $o$  elsif app_private.admin_report_permission(export_row.report_key) is not null then$o$;
  new_text text := $n$  elsif export_row.report_key like 'INVENTORY\_%' then
    result := app_private.inventory_report_rows(export_row);
  elsif app_private.admin_report_permission(export_row.report_key) is not null then$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_report_export_payload anchor not found: inventory order not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
