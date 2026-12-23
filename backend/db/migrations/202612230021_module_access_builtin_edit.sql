-- Modules & Access offers built-in roles for editing. 202612230018 meant to do this, but its patch
-- took the shortened condition for already done and skipped it.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_tenant_module_access()'::regprocedure);
  patched text := regexp_replace(definition, '\n\s*and not role_row\.system_role(?=\n\s*and role_row\.role_key not in)', '');
begin
  if patched <> definition then
    execute patched;
  elsif definition ~ 'not role_row\.system_role' then
    raise exception 'get_tenant_module_access changed; patch it by hand';
  end if;
end
$patch$;
