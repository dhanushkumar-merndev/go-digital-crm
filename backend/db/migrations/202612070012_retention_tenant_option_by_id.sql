-- The dealership page's "Soft delete…" link opens Data Retention with that dealership chosen,
-- so the tenant picker must find a tenant by its id as well as by name or slug.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_platform_retention_tenant_options(text)'::regprocedure);
  anchor text := $a$      or organization_row.slug ilike '%' || escaped_search || '%' escape '\'$a$;
  replacement text := $r$      or organization_row.slug ilike '%' || escaped_search || '%' escape '\'
      or organization_row.id::text = lower(normalized_search)$r$;
begin
  if position('organization_row.id::text = lower(normalized_search)' in definition) > 0 then
    return;
  end if;
  if position(anchor in definition) = 0 then
    raise exception 'get_platform_retention_tenant_options anchor not found';
  end if;
  execute replace(definition, anchor, replacement);
end;
$patch$;
