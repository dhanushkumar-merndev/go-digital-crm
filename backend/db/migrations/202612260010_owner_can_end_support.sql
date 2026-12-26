-- The Business Owner and Client Admin can end a support session early. During the session the
-- dealership is closed to its own users, so the extra organization-wide check always refused them;
-- is_tenant_support_controller already demands that scope.
do $$
declare
  body text := pg_get_functiondef('public.end_support_session(uuid,text)'::regprocedure);
  mark text := '
      and app_private.has_organization_wide_scope(session_row.organization_id)';
begin
  if (length(body) - length(replace(body, mark, ''))) / length(mark) <> 1 then
    raise exception 'patch missed: end_support_session';
  end if;
  execute replace(body, mark, '');
end $$;
