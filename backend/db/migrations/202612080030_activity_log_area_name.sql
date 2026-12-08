-- get_inventory_activity_log: the area filter variable shared its name with the area column.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_inventory_activity_log(text, uuid, text, date, date, integer, integer)'::regprocedure);
begin
  if position('area_filter' in definition) > 0 then
    return;
  end if;
  if position($o$  area text := upper(coalesce(target_area, 'ALL'));$o$ in definition) = 0 then
    raise exception 'get_inventory_activity_log anchor not found';
  end if;
  definition := replace(definition, $o$  area text := upper(coalesce(target_area, 'ALL'));$o$,
                                    $n$  area_filter text := upper(coalesce(target_area, 'ALL'));$n$);
  definition := replace(definition, $o$  if area not in ('ALL',$o$, $n$  if area_filter not in ('ALL',$n$);
  definition := replace(definition, $o$    where (area = 'ALL' or base.area = area)$o$,
                                    $n$    where (area_filter = 'ALL' or base.area = area_filter)$n$);
  execute definition;
end;
$patch$;
