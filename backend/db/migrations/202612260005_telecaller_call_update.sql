-- Telecallers get call.update when a dealership is created (apply_default_call_role_permissions),
-- but dealerships seeded before that miss it, so finishing a logged call answered
-- PERMISSION_DENIED. A dealership that took the permission away itself keeps its choice.
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.role_permissions (role_id, permission_id)
select r.id, p.id
from public.roles r
join public.permissions p on p.permission_key = 'call.update'
where r.role_key = 'telecaller_bdc' and r.system_role and r.organization_id is not null
  and not exists (
    select 1 from public.role_permission_overrides o
    where o.role_id = r.id and o.permission_id = p.id and o.change = 'REVOKED')
on conflict do nothing;
select set_config('request.jwt.claims', '', true);
