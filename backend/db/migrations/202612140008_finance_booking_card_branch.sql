-- Finance: the Sales Consultant uploads loan documents from the booking and Customer 360. The upload
-- is presigned for the finance case's branch, so get_booking_finance now returns branch_id.
-- Patched in place from the live definition; the patch must match once.

do $patch$
declare
  definition text := pg_get_functiondef('public.get_booking_finance(uuid, uuid)'::regprocedure);
  old_text text := '''id'', case_row.id, ''case_number''';
begin
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'finance patch: expected one match in get_booking_finance';
  end if;
  execute replace(definition, old_text, '''id'', case_row.id, ''branch_id'', case_row.branch_id, ''case_number''');
end
$patch$;
