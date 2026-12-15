-- Finance: a person's "open cases" counts only cases in the branches the viewer can work.
--
-- get_finance_assignees, get_finance_performance and the FINANCE_TEAM report counted every open
-- case assigned to a person across the organization, so a manager with old cases in a branch they
-- no longer cover saw a bigger number than the case list showed. The functions are patched in
-- place from their live definitions; each patch must match exactly once or the migration stops.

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
      ('public.get_finance_assignees(uuid)'::regprocedure, array[array[
        'and case_row.deleted_at is null
                       and case_row.status not in (''DISBURSED'', ''REJECTED'', ''CANCELLED'')))',
        'and case_row.deleted_at is null
                       and case_row.branch_id = any(app_private.finance_branch_ids(organization))
                       and case_row.status not in (''DISBURSED'', ''REJECTED'', ''CANCELLED'')))']]),
      ('public.get_finance_performance(date, date, uuid, text)'::regprocedure, array[array[
        'and c.assigned_user_id = person and c.deleted_at is null',
        'and c.assigned_user_id = person and c.deleted_at is null and c.branch_id = any(branch_ids)'],
       array[
        'and c.assigned_user_id = people.id and c.deleted_at is null',
        'and c.assigned_user_id = people.id and c.deleted_at is null and c.branch_id = any(branch_ids)']]),
      ('app_private.finance_report_rows(public.report_exports)'::regprocedure, array[array[
        'and c.assigned_user_id = profile_row.id and c.deleted_at is null',
        'and c.assigned_user_id = profile_row.id and c.deleted_at is null and c.branch_id = any(branch_ids)']])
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
