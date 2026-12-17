-- Accessories desk, part 6 (owner plan 2026-12-17): the quotation lists return which catalogue item
-- or pack an Accessories line is, so a revised quotation keeps the Sales Consultant's picks instead of
-- turning them into a plain amount. Patched from the live definitions; skipped once applied.
do $patch$
declare
  target regprocedure;
  definition text;
  old_text text := $o$        'adjustment', item_row.adjustment
      ) order by item_row.created_at, item_row.id)$o$;
  new_text text := $n$        'adjustment', item_row.adjustment,
        'accessory_id', item_row.accessory_id,
        'accessory_pack_id', item_row.accessory_pack_id
      ) order by item_row.created_at, item_row.id)$n$;
begin
  foreach target in array array[
    'app_private.get_sales_consultant_quotation_workspace_page(uuid,uuid,uuid[],boolean,text,text,integer,integer,text)'::regprocedure,
    'public.get_quotation_workspace_page_legacy(text,text,integer,integer,text)'::regprocedure]
  loop
    definition := pg_get_functiondef(target);
    continue when position('''accessory_pack_id'', item_row.accessory_pack_id' in definition) > 0;
    if array_length(string_to_array(definition, old_text), 1) <> 2 then
      raise exception '% items anchor not found once', target;
    end if;
    execute replace(definition, old_text, new_text);
  end loop;
end;
$patch$;

-- Customer 360 shows the Accessories card of each booking of the customer the caller can see,
-- newest first. A booking the caller cannot open is skipped rather than failing the list.
create or replace function public.get_customer_accessories_cards(target_customer_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.accessories_actor_org('accessories.view', false);
  booking_row record;
  cards jsonb := '[]'::jsonb;
begin
  for booking_row in
    select booking.id from public.bookings booking
    where booking.organization_id = organization and booking.customer_id = target_customer_id
      and booking.deleted_at is null
      and (exists (select 1 from public.accessory_fitment_jobs job where job.booking_id = booking.id)
           or exists (select 1 from public.booking_accessories item where item.booking_id = booking.id))
    order by booking.created_at desc, booking.id
    limit 5
  loop
    begin
      cards := cards || jsonb_build_array(public.get_booking_accessories_card(booking_row.id));
    exception when sqlstate 'P0002' then
      null;
    end;
  end loop;
  return cards;
end;
$$;
revoke all on function public.get_customer_accessories_cards(uuid) from public, anon;
grant execute on function public.get_customer_accessories_cards(uuid) to authenticated;
