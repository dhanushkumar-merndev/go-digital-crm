-- Vehicle Inventory gets a "Received" date-range filter (IST dates, both ends inclusive).
-- The function gains two optional parameters, so it is recreated under the new signature from
-- its live body (keeping every earlier patch) and the old signature is dropped, leaving one
-- function for PostgREST to resolve.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_stock_unit_page(text, integer, integer, text, uuid, text, text)'::regprocedure);
  old_head text := $o$target_sort text DEFAULT 'received:desc'::text)$o$;
  new_head text := $n$target_sort text DEFAULT 'received:desc'::text, target_received_from date DEFAULT NULL::date, target_received_to date DEFAULT NULL::date)$n$;
  old_where text := $o$        or (normalized_age = '90_PLUS' and scoped_row.days_in_stock > 90)
      )$o$;
  new_where text := $n$        or (normalized_age = '90_PLUS' and scoped_row.days_in_stock > 90)
      )
      and (target_received_from is null
           or (coalesce(scoped_row.received_at, scoped_row.created_at) at time zone 'Asia/Kolkata')::date >= target_received_from)
      and (target_received_to is null
           or (coalesce(scoped_row.received_at, scoped_row.created_at) at time zone 'Asia/Kolkata')::date <= target_received_to)$n$;
begin
  if to_regprocedure('public.get_stock_unit_page(text, integer, integer, text, uuid, text, text, date, date)') is not null then
    return;
  end if;
  if position(old_head in definition) = 0 or position(old_where in definition) = 0 then
    raise exception 'get_stock_unit_page anchor not found: received range not applied';
  end if;
  execute replace(replace(definition, old_head, new_head), old_where, new_where);
  drop function public.get_stock_unit_page(text, integer, integer, text, uuid, text, text);
  revoke all on function public.get_stock_unit_page(text, integer, integer, text, uuid, text, text, date, date) from public, anon;
  grant execute on function public.get_stock_unit_page(text, integer, integer, text, uuid, text, text, date, date) to authenticated, service_role;
end;
$patch$;
