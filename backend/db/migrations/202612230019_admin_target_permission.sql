-- Client Admin and System Administrator could not add or edit a Sales Manager or Team Manager:
-- those roles hold target.assign (202612110003) and nobody gives a role with a permission they
-- lack. The admins hold it too now. Setting staff targets still belongs to the managers'
-- own pages; this only lets the admins hand the role out.
create or replace function app_private.apply_default_target_permissions()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if new.organization_id is null or not new.system_role then
    return new;
  end if;
  insert into public.role_permissions (role_id, permission_id)
  select new.id, p.id
  from public.permissions p
  where new.role_key in ('team_manager', 'showroom_manager', 'client_admin', 'system_administrator')
    and p.permission_key = 'target.assign'
  on conflict do nothing;
  return new;
end;
$$;

select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.role_permissions (role_id, permission_id)
select role_row.id, permission_row.id
from public.roles role_row
cross join public.permissions permission_row
where role_row.system_role
  and role_row.organization_id is not null
  and role_row.role_key in ('client_admin', 'system_administrator')
  and permission_row.permission_key = 'target.assign'
on conflict do nothing;
select set_config('request.jwt.claims', '', true);
