-- A made report was shown to, and could be downloaded by, everyone with Reports in that branch, also when they may
-- not make that report themselves (payout, collected against paid, payment overrides, team reports).
-- Now: your own reports, and those of people below you, when you may make that report and have that branch.

create function app_private.may_make_report(target_organization_id uuid, target_report_key text) returns boolean
language plpgsql stable security definer set search_path to '' as $$
declare needed text[] := app_private.admin_report_permission(target_report_key);
begin
  if not app_private.has_permission(target_organization_id, 'report.export') then return false; end if;
  if needed is not null and not exists (select 1 from unnest(needed) n(permission_key)
    where app_private.has_permission(target_organization_id, n.permission_key)) then return false; end if;
  return case target_report_key
    when 'MKT_APPROVALS' then app_private.is_marketing_lead(target_organization_id)
    when 'ACCESSORY_TEAM' then app_private.is_accessories_lead(target_organization_id)
    when 'CARE_TEAM' then app_private.is_care_lead(target_organization_id)
    when 'EXCHANGE_APPROVALS' then app_private.is_exchange_lead(target_organization_id)
    when 'DELIVERY_OVERRIDES' then app_private.is_delivery_lead(target_organization_id)
    when 'RTO_COLLECTED_VS_PAID' then app_private.is_rto_lead(target_organization_id)
    when 'INSURANCE_PAYOUT' then app_private.is_insurance_lead(target_organization_id)
    when 'FINANCE_PAYOUT' then app_private.is_finance_lead(target_organization_id)
    else true end;
end $$;
revoke all on function app_private.may_make_report(uuid, text) from public, anon, authenticated;

-- The highest level a person has, also from a role that was switched off, so a report a manager made does not open up
-- to the desk when that manager leaves.
create function app_private.report_level(target_organization_id uuid, target_user_id uuid) returns integer
language sql stable security definer set search_path to '' as $$
  select coalesce(max(r.authority_level), 0) from public.user_role_assignments a join public.roles r on r.id = a.role_id
  where a.organization_id = target_organization_id and a.user_id = target_user_id
$$;
revoke all on function app_private.report_level(uuid, uuid) from public, anon, authenticated;

create function app_private.may_read_report(target_organization_id uuid, target_branch_id uuid, target_requested_by uuid, target_report_key text) returns boolean
language plpgsql stable security definer set search_path to '' as $$
declare wide boolean; mine integer; theirs integer;
begin
  if not app_private.has_permission(target_organization_id, 'report.view') then return false; end if;
  if target_requested_by = auth.uid() then return true; end if;
  wide := app_private.has_organization_wide_scope(target_organization_id);
  if not (wide or (target_branch_id is not null and app_private.can_access_branch(target_organization_id, target_branch_id))) then return false; end if;
  mine := (select coalesce(max(r.authority_level), 0) from public.user_role_assignments a join public.roles r on r.id = a.role_id
    where a.organization_id = target_organization_id and a.user_id = auth.uid() and a.active);
  theirs := app_private.report_level(target_organization_id, target_requested_by);
  return (mine > theirs or (mine = theirs and wide)) and app_private.may_make_report(target_organization_id, target_report_key);
end $$;
revoke all on function app_private.may_read_report(uuid, uuid, uuid, text) from public, anon;
-- The read policy below calls it as the signed-in person.
grant execute on function app_private.may_read_report(uuid, uuid, uuid, text) to authenticated;

alter policy report_exports_read on public.report_exports
  using (app_private.may_read_report(organization_id, branch_id, requested_by, report_key));

select app_private.patch_function('public.authorize_report_export_download(uuid)',
$a$      and app_private.has_permission(export_row.organization_id, 'report.view')
      and (export_row.requested_by = auth.uid() or (export_row.branch_id is null and app_private.has_organization_wide_scope(export_row.organization_id)) or (export_row.branch_id is not null and app_private.can_access_branch(export_row.organization_id, export_row.branch_id)))$a$,
$b$      and app_private.may_read_report(export_row.organization_id, export_row.branch_id, export_row.requested_by, export_row.report_key)$b$);

-- The list asks once per kind of report, person and branch, not once per file.
select app_private.patch_function('public.get_report_exports_page(text,integer,integer)',
$a$    with authorized as materialized ($a$,
$b$    with allowed as materialized (
      select k.*, app_private.may_read_report(current_organization_id, k.branch_id, k.requested_by, k.report_key) as ok
      from (select distinct branch_id, requested_by, report_key from public.report_exports where organization_id = current_organization_id) k
    ), authorized as materialized ($b$,
$a$        and (export_row.requested_by = auth.uid()
          or (export_row.branch_id is null and app_private.has_organization_wide_scope(current_organization_id))
          or (export_row.branch_id is not null and app_private.can_access_branch(current_organization_id, export_row.branch_id)))$a$,
$b$        and exists (select 1 from allowed a where a.ok and a.requested_by = export_row.requested_by
          and a.report_key = export_row.report_key and a.branch_id is not distinct from export_row.branch_id)$b$);

-- Making a report and seeing one ask the same question.
do $$
declare definition text := pg_get_functiondef('public.request_report_export(text,uuid,uuid,text,date,date)'::regprocedure);
  first_line constant text := '  if app_private.admin_report_permission(normalized_key) is not null and not exists (';
  after_line constant text := '  if target_from is not null and target_to is not null and target_from > target_to then';
  s integer := position(first_line in definition); e integer := position(after_line in definition);
begin
  if s = 0 or e = 0 or e < s then raise exception 'request_report_export has changed'; end if;
  execute left(definition, s - 1) || $n$  if not app_private.may_make_report(current_organization_id, normalized_key) then
    raise exception using errcode = '42501', message = 'REPORT_EXPORT_PERMISSION_REQUIRED';
  end if;
$n$ || substring(definition from e);
end $$;
