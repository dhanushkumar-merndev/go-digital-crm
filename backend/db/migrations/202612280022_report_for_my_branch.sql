-- "All my branches" in Reports was refused for someone who has one branch (AGENTS.md 8.1): it means
-- that branch. Someone with several, but not all, still picks one, as before.
select app_private.patch_function('public.request_report_export(text,uuid,uuid,text,date,date)',
$a$  if target_branch_id is null then
    if not app_private.has_organization_wide_scope(current_organization_id)$a$,
$b$  if target_branch_id is null and not app_private.has_organization_wide_scope(current_organization_id) then
    select case when count(*) = 1 then (array_agg(b.id))[1] end into target_branch_id
    from public.branches b
    where b.organization_id = current_organization_id and b.active and b.deleted_at is null
      and app_private.can_access_branch(current_organization_id, b.id);
  end if;
  if target_branch_id is null then
    if not app_private.has_organization_wide_scope(current_organization_id)$b$);
