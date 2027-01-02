-- Some features gave their rights to the dealerships that existed on that day, and not to the ones made later. In
-- a new dealership the Team Manager could not approve a discount, a consultant could not add a task, consultants
-- and managers had no message sequences on a customer, and the Digital Marketing Manager could not open campaigns
-- their own Executive could. Every dealership now gets them, also when it is created. A right that a dealership
-- took away itself stays away.
create function app_private.late_default_permissions(target_role_key text)
returns text[] language sql stable security definer set search_path to '' as $$
  select case target_role_key
    when 'sales_consultant' then array['task.create', 'customer.drip.view', 'customer.drip.manage']
    when 'team_manager' then array['approval.decide', 'customer.drip.view', 'customer.drip.manage']
    when 'showroom_manager' then array['customer.drip.view', 'customer.drip.manage']
    when 'gm_sales' then array['customer.drip.view', 'customer.drip.manage']
    -- The Manager can do everything their Executive can.
    when 'digital_marketing_manager' then app_private.digital_marketing_executive_permissions()
    else '{}'::text[] end
$$;
revoke all on function app_private.late_default_permissions(text) from public, anon, authenticated;

create function app_private.apply_late_default_permissions() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  if new.organization_id is not null and new.system_role then
    insert into public.role_permissions (role_id, permission_id)
    select new.id, p.id from public.permissions p
    where p.permission_key = any(app_private.late_default_permissions(new.role_key))
    on conflict do nothing;
  end if;
  return new;
end $$;
revoke all on function app_private.apply_late_default_permissions() from public, anon, authenticated;
create trigger roles_apply_late_default_permissions after insert on public.roles
  for each row execute function app_private.apply_late_default_permissions();

do $$
declare claims text := current_setting('request.jwt.claims', true);
begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  insert into public.role_permissions (role_id, permission_id)
  select r.id, p.id from public.roles r
  join public.permissions p on p.permission_key = any(app_private.late_default_permissions(r.role_key))
  where r.system_role and r.organization_id is not null
    and not exists (select 1 from public.role_permission_overrides o
      where o.role_id = r.id and o.permission_id = p.id and o.change = 'REVOKED')
  on conflict do nothing;
  perform set_config('request.jwt.claims', coalesce(claims, ''), true);
end $$;
