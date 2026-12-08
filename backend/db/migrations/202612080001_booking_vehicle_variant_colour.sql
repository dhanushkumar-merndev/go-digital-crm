-- A booking records which car the customer bought: variant and colour (AGENTS.md §54.2 §33).
-- Without them Inventory could not tell which waiting booking an available car can go to; the
-- quotation held only free text such as "Curvv".
--
-- * bookings.variant_id, bookings.color (nullable: older bookings and other sources).
-- * create_booking_from_quotation takes target_variant_id and target_color (both optional so
--   older callers keep working); the variant must belong to the dealership and be active.
--   Patched from the live definition; the old 7-argument version is dropped so the call is
--   never ambiguous.
-- * Open bookings without a variant are back-filled from their quotation's vehicle line when
--   it names exactly one model (first active variant of that model, by name).

alter table public.bookings
  add column if not exists variant_id uuid references public.vehicle_variants(id),
  add column if not exists color text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'bookings_color_length_check') then
    alter table public.bookings
      add constraint bookings_color_length_check check (color is null or char_length(color) between 1 and 60);
  end if;
end;
$$;

create index if not exists bookings_waiting_variant_idx
  on public.bookings (organization_id, variant_id)
  where deleted_at is null and status in ('CONFIRMED', 'AWAITING_ALLOCATION');

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.create_booking_from_quotation(uuid, bigint, numeric, boolean, boolean, date, uuid)'::regprocedure);
  edits text[][] := array[
    array[$a$target_expected_delivery_date date, target_request_id uuid)$a$,
          $r$target_expected_delivery_date date, target_request_id uuid, target_variant_id uuid DEFAULT NULL::uuid, target_color text DEFAULT NULL::text)$r$],
    array[$a$    'expected_delivery_date', target_expected_delivery_date$a$,
          $r$    'expected_delivery_date', target_expected_delivery_date,
    'variant_id', target_variant_id,
    'color', nullif(btrim(coalesce(target_color, '')), '')$r$],
    array[$a$    raise exception using errcode = '23514', message = 'LEAD_IS_LOST';
  end if;
$a$,
          $r$    raise exception using errcode = '23514', message = 'LEAD_IS_LOST';
  end if;
  if target_variant_id is not null and not exists (
    select 1 from public.vehicle_variants variant_row
    where variant_row.id = target_variant_id
      and variant_row.organization_id = current_organization_id
      and variant_row.active
  ) then
    raise exception using errcode = '23514', message = 'BOOKING_VARIANT_INVALID';
  end if;
  if char_length(btrim(coalesce(target_color, ''))) > 60 then
    raise exception using errcode = '23514', message = 'BOOKING_COLOR_TOO_LONG';
  end if;
$r$],
    array[$a$    finance_required, exchange_required, expected_delivery_date, version
  ) values ($a$,
          $r$    finance_required, exchange_required, expected_delivery_date, version,
    variant_id, color
  ) values ($r$],
    array[$a$    target_expected_delivery_date, 1
  ) returning * into booking_row;$a$,
          $r$    target_expected_delivery_date, 1,
    target_variant_id, nullif(btrim(coalesce(target_color, '')), '')
  ) returning * into booking_row;$r$]
  ];
  edit text[];
begin
  if to_regprocedure('public.create_booking_from_quotation(uuid, bigint, numeric, boolean, boolean, date, uuid, uuid, text)') is not null then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if position(edit[1] in definition) = 0 then
      raise exception 'create_booking_from_quotation anchor not found: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  drop function public.create_booking_from_quotation(uuid, bigint, numeric, boolean, boolean, date, uuid);
  execute definition;
  revoke all on function public.create_booking_from_quotation(uuid, bigint, numeric, boolean, boolean, date, uuid, uuid, text) from public, anon;
  grant execute on function public.create_booking_from_quotation(uuid, bigint, numeric, boolean, boolean, date, uuid, uuid, text) to authenticated;
end;
$patch$;

-- Back-fill open bookings from the quotation's vehicle line (e.g. "Curvv" -> first active
-- Curvv variant). Only exact single-model matches; anything ambiguous stays empty.
with vehicle_line as (
  select booking_row.id as booking_id, booking_row.organization_id,
    btrim(item_row.description) as model_text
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
      from public.vehicle_models model_row
      join public.vehicle_variants variant_row
        on variant_row.model_id = model_row.id and variant_row.active
      where model_row.organization_id = vehicle_line.organization_id
        and lower(model_row.name) = lower(vehicle_line.model_text)
      order by variant_row.name, variant_row.id
      limit 1
    ) as variant_id
  from vehicle_line
)
update public.bookings booking_row
set variant_id = matched.variant_id
from matched
where booking_row.id = matched.booking_id and matched.variant_id is not null;

-- Allocated bookings take the variant and colour of the car they actually got.
update public.bookings booking_row
set variant_id = coalesce(booking_row.variant_id, unit_row.variant_id),
    color = coalesce(booking_row.color, unit_row.color)
from public.stock_allocations allocation_row
join public.stock_units unit_row on unit_row.id = allocation_row.stock_unit_id
where allocation_row.booking_id = booking_row.id
  and allocation_row.status in ('ALLOCATED', 'READY_FOR_DELIVERY', 'DELIVERED')
  and (booking_row.variant_id is null or booking_row.color is null);
