-- Allocation history shows where each allocated car is now, not only the allocation row's own
-- status (which stays ALLOCATED after the car is prepared and handed over):
--   ALLOCATED            held for the booking, not ready yet
--   READY_FOR_DELIVERY   the car is ready for handover
--   DELIVERED            handed over to the customer
--   RELEASED / CANCELLED the allocation was undone
-- get_stock_allocation_page returns this as `stage`, filters on it (the older status values keep
-- working) and counts it in the KPIs. Patched from the live body, never re-emitted.
do $migration$
declare
  definition text := pg_get_functiondef(
    'public.get_stock_allocation_page(text, integer, integer, text, uuid, text, date, date)'::regprocedure);
  anchors text[] := array[
    $a$    'ON_HOLD', 'RELEASED', 'CANCELLED'
  ) then$a$,
    $a$      stock_row.status as stock_status,$a$,
    $a$    where (normalized_status = 'ALL' or scoped_row.status = normalized_status)$a$,
    $a$      'released', count(*) filter (where scoped_row.status = 'RELEASED')$a$
  ];
  anchor text;
begin
  if position('as stage,' in definition) > 0 then
    return;
  end if;
  foreach anchor in array anchors loop
    if position(anchor in definition) = 0 then
      raise exception 'get_stock_allocation_page anchor not found: %', anchor;
    end if;
  end loop;

  definition := replace(definition, anchors[1],
    $r$    'ON_HOLD', 'RELEASED', 'CANCELLED', 'READY_FOR_DELIVERY', 'DELIVERED'
  ) then$r$);
  definition := replace(definition, anchors[2],
    $r$      stock_row.status as stock_status,
      case
        when allocation_row.status in ('RELEASED', 'CANCELLED') then allocation_row.status
        when stock_row.status::text in ('DELIVERED', 'READY_FOR_DELIVERY') then stock_row.status::text
        else allocation_row.status
      end as stage,$r$);
  definition := replace(definition, anchors[3],
    $r$    where (normalized_status = 'ALL' or scoped_row.stage = normalized_status)$r$);
  definition := replace(definition, anchors[4],
    $r$      'released', count(*) filter (where scoped_row.status = 'RELEASED'),
      'held', count(*) filter (where scoped_row.stage in ('RESERVED', 'ALLOCATED')),
      'ready', count(*) filter (where scoped_row.stage = 'READY_FOR_DELIVERY'),
      'delivered', count(*) filter (where scoped_row.stage = 'DELIVERED'),
      'undone', count(*) filter (where scoped_row.stage in ('RELEASED', 'CANCELLED'))$r$);
  execute definition;
end;
$migration$;
