-- adjust_accessory_stock wrote 'accessory.stock_receiveed'; use accessory.stock_received /
-- accessory.stock_adjusted.
do $patch$
declare
  definition text := pg_get_functiondef('public.adjust_accessory_stock(uuid, uuid, text, integer, text)'::regprocedure);
  old_text text := $o$'accessory.stock_' || lower(kind) || 'ed'$o$;
  new_text text := $n$case when kind = 'RECEIVE' then 'accessory.stock_received' else 'accessory.stock_adjusted' end$n$;
begin
  if position('accessory.stock_received' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'adjust_accessory_stock anchor not found';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
