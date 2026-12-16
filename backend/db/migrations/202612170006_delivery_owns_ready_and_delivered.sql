-- Delivery desk (owner plan 2026-12-16): only the Delivery desk makes a car Ready for delivery or
-- Delivered. The Inventory screen could still move an allocated car to READY_FOR_DELIVERY and then
-- DELIVERED by hand, and the booking followed it, so a car could leave without the payment,
-- insurance, registration and PDI checks or a gate pass. The desk moves the car itself
-- (app_private.sync_car_from_delivery updates stock_units directly), so the hand-made step is
-- refused with USE_DELIVERY_DESK. Patched from the live definition; skipped once applied.

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.set_stock_unit_status(uuid,bigint,text,text,uuid)'::regprocedure);
  old_text text := $o$    raise exception using errcode = '22023', message = 'INVALID_STOCK_STATUS_REQUEST';
  end if;
$o$;
  new_text text := $n$    raise exception using errcode = '22023', message = 'INVALID_STOCK_STATUS_REQUEST';
  end if;
  -- Ready for delivery and Delivered belong to the Delivery desk (2026-12-17).
  if normalized_status in ('READY_FOR_DELIVERY', 'DELIVERED') then
    raise exception using errcode = '42501', message = 'USE_DELIVERY_DESK';
  end if;
$n$;
begin
  if position('USE_DELIVERY_DESK' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'set_stock_unit_status anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
