-- Bulk customer import needs branch-wide scope, not only customer.create.
--
-- Telecallers and Sales Consultants hold customer.create so they can link a customer to
-- their own lead. A whole spreadsheet of customers is dealership data entry, so the import
-- also requires an active role scoped to at least one branch (ONE_BRANCH, SELECTED_BRANCHES,
-- ALL_BRANCHES or ORGANIZATION); own-records and own-team users are refused.

do $patch$
declare
  definition text := pg_get_functiondef('public.import_customers(jsonb, boolean)'::regprocedure);
  anchor constant text := '  if not app_private.has_permission(org, ''customer.create'') then';
begin
  if position(anchor in definition) = 0 then
    raise exception 'import_customers permission anchor not found';
  end if;
  execute replace(definition, anchor,
    '  if not app_private.has_permission(org, ''customer.create'')' || chr(10) ||
    '    or not exists (select 1 from public.user_role_assignments a' || chr(10) ||
    '      where a.user_id = auth.uid() and a.organization_id = org and a.active' || chr(10) ||
    '        and a.data_scope::text in (''ONE_BRANCH'', ''SELECTED_BRANCHES'', ''ALL_BRANCHES'', ''ORGANIZATION'')) then');
end;
$patch$;
