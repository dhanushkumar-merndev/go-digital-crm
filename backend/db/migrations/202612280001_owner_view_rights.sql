-- The Business Owner looks at everything and edits nothing outside their own pages. Demo dealerships
-- were seeded with every *.manage right, while a newly created one could not even read leads, calls
-- or stock. Both now hold the same list.

create or replace function app_private.owner_default_permissions() returns text[]
language sql immutable set search_path to '' as $$
  select array[
    -- What they read.
    'customer.view', 'lead.view', 'call.view', 'message.view', 'followup.view', 'appointment.view', 'test_drive.view',
    'quotation.view', 'booking.view', 'inventory.view', 'inventory.stock_check', 'accessories.view', 'finance.view',
    'insurance.view', 'rto.view', 'exchange.view', 'delivery.view', 'customer_care.view', 'marketing.view',
    'marketing.automation.view', 'customer.drip.view', 'integration.view', 'credit.view', 'audit.view', 'report.view',
    -- What they do on their own pages: reports, company papers, the AI summary, support sessions.
    'report.export', 'document.upload', 'document.download', 'credit.consume', 'support.request', 'support.approve']
$$;
revoke all on function app_private.owner_default_permissions() from public;

create or replace function app_private.apply_default_owner_permissions() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  if new.organization_id is not null and new.system_role and new.role_key = 'business_owner' then
    insert into public.role_permissions (role_id, permission_id)
    select new.id, p.id from public.permissions p
    where p.permission_key = any(app_private.owner_default_permissions())
    on conflict do nothing;
  end if;
  return new;
end $$;
revoke all on function app_private.apply_default_owner_permissions() from public;
drop trigger if exists roles_apply_default_owner_permissions on public.roles;
create trigger roles_apply_default_owner_permissions after insert on public.roles
  for each row execute function app_private.apply_default_owner_permissions();

do $$
declare claims text := current_setting('request.jwt.claims', true);
begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  delete from public.role_permissions rp using public.roles r, public.permissions p
  where r.id = rp.role_id and p.id = rp.permission_id and r.role_key = 'business_owner' and r.organization_id is not null
    and not (p.permission_key = any(app_private.owner_default_permissions()));
  insert into public.role_permissions (role_id, permission_id)
  select r.id, p.id from public.roles r cross join public.permissions p
  where r.role_key = 'business_owner' and r.organization_id is not null
    and p.permission_key = any(app_private.owner_default_permissions())
  on conflict do nothing;
  perform set_config('request.jwt.claims', coalesce(claims, ''), true);
end $$;
