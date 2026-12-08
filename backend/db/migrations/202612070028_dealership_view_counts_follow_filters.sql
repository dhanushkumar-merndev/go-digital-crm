-- Dealerships: the quick-view tab counts ignored status, state and created-date filters, so a
-- tab could read "49" over an empty list. They now use the same filters as the list itself
-- (search, status incl. soft-deleted rule, plan, state, created dates). Patched from live.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_platform_dealership_page(text, text, uuid, text, date, date, text, integer, integer, text)'::regprocedure);
  old_text text := $o$    from public.organizations organization_row
    where organization_row.deleted_at is null
      and (target_plan_id is null or organization_row.plan_id = target_plan_id)
      and (search_text is null or organization_row.name ilike '%' || search_text || '%'
           or organization_row.slug ilike '%' || search_text || '%')
  ), flags as ($o$;
  new_text text := $n$    from public.organizations organization_row
    -- The same filters as the list, so every tab count is what the tab will show.
    where (status_filter is null or organization_row.status::text = status_filter)
      and (status_filter = 'SOFT_DELETED' or organization_row.deleted_at is null)
      and (target_plan_id is null or organization_row.plan_id = target_plan_id)
      and (target_state is null or organization_row.state ilike btrim(target_state))
      and (target_created_from is null
        or organization_row.created_at >= timezone('Asia/Kolkata', target_created_from::timestamp))
      and (target_created_to is null
        or organization_row.created_at < timezone('Asia/Kolkata', (target_created_to + 1)::timestamp))
      and (
        search_text is null
        or organization_row.name ilike '%' || search_text || '%'
        or organization_row.slug ilike '%' || search_text || '%'
        or organization_row.legal_name ilike '%' || search_text || '%'
        or organization_row.id::text = lower(search_text)
        or exists (
          select 1 from public.profiles owner_row
          where owner_row.id = organization_row.primary_owner_id
            and (owner_row.email ilike '%' || search_text || '%'
              or owner_row.phone ilike '%' || search_text || '%')
        )
      )
  ), flags as ($n$;
begin
  if position('every tab count is what the tab will show' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_platform_dealership_page anchor not found: view count filters not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
