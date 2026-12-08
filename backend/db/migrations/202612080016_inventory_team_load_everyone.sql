-- Team load on the Inventory dashboard lists every active inventory person in scope, including
-- those with no request yet (the manager sees who is free), not only people who took one.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_inventory_dashboard_work(uuid)'::regprocedure);
  old_text text := $o$        from requests request_row
        join public.profiles profile_row on profile_row.id = request_row.claimed_by
        group by profile_row.id, profile_row.full_name) load), '[]'::jsonb) else null end,$o$;
  new_text text := $n$        from public.profiles profile_row
        left join requests request_row on request_row.claimed_by = profile_row.id
        where profile_row.organization_id = organization and profile_row.active and profile_row.deleted_at is null
          and exists (
            select 1 from public.user_role_assignments assignment_row
            join public.roles role_row on role_row.id = assignment_row.role_id
            where assignment_row.user_id = profile_row.id and assignment_row.active
              and role_row.role_key in ('inventory_manager', 'inventory_executive')
              and (assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
                   or assignment_row.scope_branch_id = any(branch_ids)
                   or coalesce(assignment_row.selected_branch_ids, '{}') && branch_ids))
        group by profile_row.id, profile_row.full_name) load), '[]'::jsonb) else null end,$n$;
begin
  if position('left join requests request_row on request_row.claimed_by = profile_row.id' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_inventory_dashboard_work anchor not found: team load not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
