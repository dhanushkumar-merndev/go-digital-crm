-- Second back-fill pass for bookings.variant_id: quotation vehicle lines usually carry the
-- full name ("Nexon EV Empowered+ 45 (ex-showroom)"), not just the model. Match
-- "<model> <variant>" (or the variant name alone) against the line with any "(…)" suffix
-- removed; the longest name wins so "Nexon EV …" is never taken for "Nexon …".
with vehicle_line as (
  select booking_row.id as booking_id, booking_row.organization_id,
    lower(btrim(regexp_replace(item_row.description, '\s*\(.*\)\s*$', ''))) as line
  from public.bookings booking_row
  join public.quotation_items item_row
    on item_row.quotation_id = booking_row.quotation_id
   and item_row.item_type = 'VEHICLE'
   and item_row.deleted_at is null
  where booking_row.variant_id is null
    and booking_row.deleted_at is null
    and booking_row.status in ('CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED', 'READY_FOR_DELIVERY')
), matched as (
  select vehicle_line.booking_id,
    (
      select variant_row.id
      from public.vehicle_variants variant_row
      join public.vehicle_models model_row on model_row.id = variant_row.model_id
      where variant_row.organization_id = vehicle_line.organization_id
        and variant_row.active
        and (vehicle_line.line = lower(model_row.name || ' ' || variant_row.name)
             or vehicle_line.line = lower(variant_row.name))
      order by char_length(model_row.name || ' ' || variant_row.name) desc, variant_row.id
      limit 1
    ) as variant_id
  from vehicle_line
)
update public.bookings booking_row
set variant_id = matched.variant_id
from matched
where booking_row.id = matched.booking_id and matched.variant_id is not null;
