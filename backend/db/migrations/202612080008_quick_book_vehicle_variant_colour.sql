-- quick_book_lead (book straight from the lead) records the car too: target_variant_id and
-- target_color, passed through to create_booking_from_quotation (202612080001). Both are
-- optional so older callers keep working. Patched from the live definition; the old
-- 9-argument version is dropped so a call is never ambiguous.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.quick_book_lead(uuid, uuid, bigint, jsonb, numeric, boolean, boolean, date, uuid)'::regprocedure);
  edits text[][] := array[
    array[$a$target_expected_delivery_date date, target_request_id uuid)$a$,
          $r$target_expected_delivery_date date, target_request_id uuid, target_variant_id uuid DEFAULT NULL::uuid, target_color text DEFAULT NULL::text)$r$],
    array[$a$    md5(target_request_id::text || ':quick-book:booking')::uuid
  );$a$,
          $r$    md5(target_request_id::text || ':quick-book:booking')::uuid,
    target_variant_id, target_color
  );$r$]
  ];
  edit text[];
begin
  if to_regprocedure('public.quick_book_lead(uuid, uuid, bigint, jsonb, numeric, boolean, boolean, date, uuid, uuid, text)') is not null then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if position(edit[1] in definition) = 0 then
      raise exception 'quick_book_lead anchor not found: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  drop function public.quick_book_lead(uuid, uuid, bigint, jsonb, numeric, boolean, boolean, date, uuid);
  execute definition;
  revoke all on function public.quick_book_lead(uuid, uuid, bigint, jsonb, numeric, boolean, boolean, date, uuid, uuid, text) from public, anon;
  grant execute on function public.quick_book_lead(uuid, uuid, bigint, jsonb, numeric, boolean, boolean, date, uuid, uuid, text) to authenticated;
end;
$patch$;
