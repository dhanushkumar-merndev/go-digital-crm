-- My profile shows the user's mobile number, read-only (manual QA 2026-11-26).
--
-- The number is set by whoever creates or edits the user (Users page), and it is the phone the
-- built-in calling rings first on a click-to-call, so the user needs to see which number that
-- is without being able to change it. get_workspace_bootstrap already reads the caller's own
-- profile row; it now also returns its phone. Nothing about another user is exposed.

do $patch$
declare
  definition text := pg_get_functiondef('public.get_workspace_bootstrap()'::regprocedure);
  anchor constant text := '    ''email'', profile_row.email,
';
begin
  if (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 then
    raise exception 'get_workspace_bootstrap email anchor not found once';
  end if;
  execute replace(definition, anchor, anchor || '    ''phone'', profile_row.phone,
');
end;
$patch$;
