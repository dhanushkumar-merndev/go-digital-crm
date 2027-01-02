-- A GM or Sales Manager of two or more showrooms was offered "All my branches" on Reports and then refused. The
-- six general reports now cover exactly the showrooms of the person who asked, as the department reports do.
-- Reports about users, roles and settings still ask for one branch.
select app_private.patch_function('public.get_report_export_payload(uuid)',
$a$declare result jsonb;
begin$a$,
$b$declare result jsonb;
declare showroom_ids uuid[]; -- null: every showroom, and records that are not in one yet
begin$b$,
$a$  if export_row.report_key = 'LEADS' then$a$,
$b$  if export_row.branch_id is not null or not exists (select 1 from public.user_role_assignments a
      where a.user_id = export_row.requested_by and a.active and a.data_scope in ('ALL_BRANCHES', 'ORGANIZATION', 'PLATFORM')) then
    showroom_ids := app_private.report_branch_ids(export_row.organization_id, export_row.requested_by, export_row.branch_id);
  end if;
  if export_row.report_key = 'LEADS' then$b$,
$a$(export_row.branch_id is null or branch_id = export_row.branch_id)$a$,
$b$(showroom_ids is null or branch_id = any(showroom_ids))$b$);
select app_private.patch_function('public.request_report_export(text,uuid,uuid,text,date,date)',
$a$       and normalized_key not like 'INVENTORY\_%'$a$,
$b$       and normalized_key not in ('LEADS', 'CALLS', 'APPOINTMENTS', 'SALES', 'INVENTORY', 'MARKETING')
       and normalized_key not like 'INVENTORY\_%'$b$);
