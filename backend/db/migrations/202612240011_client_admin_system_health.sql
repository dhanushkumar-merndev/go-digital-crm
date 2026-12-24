-- System Health is a Client Admin page too (product decision 2026-12-24). The function was limited to
-- the System Administrator role; branch scope and the integration permission still apply inside it.
do $$
declare
  body text := pg_get_functiondef('public.get_system_administrator_health_workspace()'::regprocedure);
  mark text := 'and role_row.role_key = ''system_administrator''';
begin
  if strpos(body, mark) = 0 then
    raise exception 'system health patch missed';
  end if;
  execute replace(body, mark, 'and role_row.role_key in (''system_administrator'', ''client_admin'')');
end $$;
