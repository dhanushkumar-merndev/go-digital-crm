-- Vehicle Inventory opens on "In stock": every sales car still in the yard (anything but
-- DELIVERED). Before, the default was ALL, so delivered cars filled the list while the KPI above
-- said "In stock 134".
do $patch$
declare
  definition text := pg_get_functiondef('public.get_stock_unit_page(text, integer, integer, text, uuid, text, text)'::regprocedure);
  old_check text := $o$    'ALL', 'INCOMING', 'AVAILABLE', 'RESERVED', 'ALLOCATED', 'IN_TRANSIT',
    'HOLD', 'READY_FOR_DELIVERY', 'DELIVERED'
  ) then$o$;
  new_check text := $n$    'ALL', 'IN_STOCK', 'INCOMING', 'AVAILABLE', 'RESERVED', 'ALLOCATED', 'IN_TRANSIT',
    'HOLD', 'READY_FOR_DELIVERY', 'DELIVERED'
  ) then$n$;
  old_where text := $o$where (normalized_status = 'ALL' or scoped_row.status = normalized_status)$o$;
  new_where text := $n$where (normalized_status = 'ALL'
      or (normalized_status = 'IN_STOCK' and scoped_row.status <> 'DELIVERED')
      or scoped_row.status = normalized_status)$n$;
begin
  if position('IN_STOCK' in definition) > 0 then
    return;
  end if;
  if position(old_check in definition) = 0 or position(old_where in definition) = 0 then
    raise exception 'get_stock_unit_page anchor not found: in-stock filter not applied';
  end if;
  execute replace(replace(definition, old_check, new_check), old_where, new_where);
end;
$patch$;
