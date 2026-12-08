-- "Arrived this month" on the On order tab counts cars received from orders this month, so a
-- part-arrived order counts too (it used to count only orders that arrived in full).
do $patch$
declare
  definition text := pg_get_functiondef('public.get_stock_order_page(text, uuid, text, integer, integer)'::regprocedure);
  old_text text := $o$      'arrived_this_month', (select coalesce(sum(received_quantity), 0) from scoped
                             where arrived_at >= date_trunc('month', now()))),$o$;
  new_text text := $n$      'arrived_this_month', (select count(*) from public.stock_units unit_row
                             join scoped on scoped.id = unit_row.stock_order_id
                             where unit_row.created_at >= date_trunc('month', now()))),$n$;
begin
  if position('join scoped on scoped.id = unit_row.stock_order_id' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_stock_order_page anchor not found: arrived count not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
