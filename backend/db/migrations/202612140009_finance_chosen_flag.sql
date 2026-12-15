-- Finance desk: an application's "chosen" flag is false, never null, before an offer is chosen.
-- `application_row.id = case_row.chosen_application_id` is null while no offer is chosen, and the
-- web schema expects a boolean, so a case with lenders but no chosen offer could not be opened.
-- Patched from the live definition (never re-emitted).

do $patch$
declare
  definition text := pg_get_functiondef('app_private.finance_case_json(uuid, boolean)'::regprocedure);
  old_text text := '''chosen'', application_row.id = case_row.chosen_application_id)';
begin
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'finance patch: expected one match in finance_case_json';
  end if;
  execute replace(definition, old_text,
    '''chosen'', application_row.id is not distinct from case_row.chosen_application_id
          and case_row.chosen_application_id is not null)');
end
$patch$;
