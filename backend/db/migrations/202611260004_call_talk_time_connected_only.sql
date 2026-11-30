-- Talk time and average duration counted calls nobody answered.
--
-- The Calls page labels them "Total connected time" and "Per connected call", but every call
-- workspace summed duration_seconds over all of today's calls, so a 6-second unanswered call
-- showed "Connected today 0" next to "Talk time today 0:06" (manual QA 2026-11-26). Both now
-- count only calls whose outcome is CONNECTED, the same test the "Connected today" count uses.
-- No row returns anything new; only these two numbers change.

do $patch$
declare
  target regprocedure;
  definition text;
  expected integer;
  old_sum constant text := 'coalesce(sum(call_row.duration_seconds), 0)';
  new_sum constant text := 'coalesce(sum(call_row.duration_seconds) filter (
          where upper(coalesce(call_row.outcome, '''')) = ''CONNECTED''
        ), 0)';
  old_avg constant text := 'coalesce(round(avg(call_row.duration_seconds)), 0)';
  new_avg constant text := 'coalesce(round(avg(call_row.duration_seconds) filter (
          where upper(coalesce(call_row.outcome, '''')) = ''CONNECTED''
        )), 0)';
begin
  for target, expected in
    values
      ('app_private.get_scoped_call_workspace_page(text, integer, integer, text, text, text, text, text)'::regprocedure, 2),
      ('app_private.get_sales_consultant_call_workspace_page(uuid, uuid[], boolean, boolean, text, integer, integer, text, text, text, text, text)'::regprocedure, 1),
      ('public.get_call_today_summary()'::regprocedure, 1)
  loop
    definition := pg_get_functiondef(target);
    if (length(definition) - length(replace(definition, old_sum, ''))) / length(old_sum) <> expected
      or (length(definition) - length(replace(definition, old_avg, ''))) / length(old_avg) <> expected then
      raise exception '% talk-time anchors not found % time(s)', target, expected;
    end if;
    execute replace(replace(definition, old_sum, new_sum), old_avg, new_avg);
  end loop;
end;
$patch$;
