-- Finance: editing a lender application failed ("column reference lender_name is ambiguous") because
-- a variable and the column share a name. An application the lender has already decided can no
-- longer be edited either. Patched in place from the live definition; each patch must match once.

do $patch$
declare
  definition text;
  patched text;
  target regprocedure;
  edits text[][];
  edit text[];
begin
  for target, edits in
    select * from (values
      ('public.save_finance_application(uuid, uuid, bigint, jsonb, text)'::regprocedure, array[array[
        'AS $function$
declare',
        'AS $function$
<<fn>>
declare'],
       array[
        'lender_id = case when own_bank then null else lender_row.id end, lender_name = lender_name,',
        'lender_id = case when own_bank then null else lender_row.id end, lender_name = fn.lender_name,'],
       array[
        'raise exception using errcode = ''PT409'', message = ''FINANCE_APPLICATION_VERSION_CONFLICT'';
    end if;',
        'raise exception using errcode = ''PT409'', message = ''FINANCE_APPLICATION_VERSION_CONFLICT'';
    end if;
    if application_row.status not in (''SUBMITTED'', ''UNDER_REVIEW'', ''QUERY_RAISED'') then
      raise exception using errcode = ''23514'', message = ''FINANCE_APPLICATION_CLOSED'';
    end if;']])
    ) as patches(target, edits)
  loop
    definition := pg_get_functiondef(target);
    patched := definition;
    foreach edit slice 1 in array edits loop
      if array_length(string_to_array(patched, edit[1]), 1) <> 2 then
        raise exception 'finance patch: expected one match in %: %', target, edit[1];
      end if;
      patched := replace(patched, edit[1], edit[2]);
    end loop;
    execute patched;
  end loop;
end
$patch$;
