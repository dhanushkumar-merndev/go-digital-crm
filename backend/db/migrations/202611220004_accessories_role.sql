-- Accessories Team role, and permission checks on the accessory functions.
--
-- The QA checklist has an Accessories Team in the role matrix and an Accessories step in the
-- journey (Booking → … → Accessories → RTO). The accessories workspace already exists for
-- Inventory; this adds the role that works only there:
--   accessories_executive (route /accessories-executive), authority 400, branch scope.
--
-- Two permissions gate the accessory functions:
--   accessories.view    read the catalogue and a booking's accessories
--   accessories.manage  add an accessory to a booking, change its status, edit the catalogue
-- Granted to Client Admin, System Administrator, Inventory Manager, Inventory Executive and
-- the new role. Sales Consultant, Team Manager and Sales Manager get accessories.view so
-- they can see what is fitted on their customer's booking.
--
-- Fixed alongside (both were open before this change):
--   * add_booking_accessory, get_booking_accessories and set_booking_accessory_status checked
--     only that the caller was signed in, so any user of the dealership could change a
--     booking's accessories. They now require the permissions above and the booking's
--     record scope.
--   * upsert_accessory required 'inventory.manage', a permission that does not exist, so
--     only integration managers could edit the catalogue. It now requires
--     accessories.manage.

select set_config('request.jwt.claims', '{"role":"service_role"}', true);

insert into public.permissions (permission_key, module, description) values
  ('accessories.view', 'inventory', 'View the accessory catalogue and the accessories on bookings in authorized branches'),
  ('accessories.manage', 'inventory', 'Add accessories to bookings, update fitment status and maintain the accessory catalogue')
on conflict (permission_key) do nothing;

-- New organisations: the role and its grants come with the other defaults.
do $patch$
declare
  definition text := pg_get_functiondef('public.provision_default_roles(uuid)'::regprocedure);
  role_anchor constant text :=
    '    (target_organization_id, ''Inventory Executive'', ''inventory_executive'', 400, true, false),';
begin
  if position(role_anchor in definition) = 0 then
    raise exception 'provision_default_roles anchor not found';
  end if;
  execute replace(definition, role_anchor, role_anchor || chr(10) ||
    '    (target_organization_id, ''Accessories Executive'', ''accessories_executive'', 400, true, false),');
end;
$patch$;

-- The grants live in the role trigger, so they apply to new organisations and to the
-- backfill below alike.
create function app_private.apply_default_accessories_permissions()
returns trigger
language plpgsql security definer set search_path to ''
as $$
begin
  if new.organization_id is null or not new.system_role then
    return new;
  end if;
  insert into public.role_permissions (role_id, permission_id)
  select new.id, p.id
  from public.permissions p
  where (
    new.role_key in ('client_admin', 'system_administrator', 'inventory_manager',
      'inventory_executive', 'accessories_executive')
    and p.permission_key in ('accessories.view', 'accessories.manage')
  ) or (
    new.role_key in ('sales_consultant', 'team_manager', 'showroom_manager', 'gm_sales',
      'delivery_manager', 'delivery_executive')
    and p.permission_key = 'accessories.view'
  ) or (
    new.role_key = 'accessories_executive'
    and p.permission_key in ('booking.view', 'customer.view', 'inventory.stock_check',
      'inventory.view', 'document.upload', 'document.download')
  )
  on conflict do nothing;
  return new;
end;
$$;

create trigger roles_apply_default_accessories_permissions
  after insert or update of role_key, system_role on public.roles
  for each row execute function app_private.apply_default_accessories_permissions();

-- Existing organisations: add the role (its trigger grants it), then grant the two new
-- permissions to the existing system roles by touching them through the same trigger.
insert into public.roles (organization_id, name, role_key, authority_level, system_role, mfa_required)
select o.id, 'Accessories Executive', 'accessories_executive', 400, true, false
from public.organizations o
where o.deleted_at is null
  and exists (select 1 from public.roles r where r.organization_id = o.id and r.system_role)
on conflict (organization_id, role_key) do nothing;

insert into public.role_permissions (role_id, permission_id)
select r.id, p.id
from public.roles r
join public.permissions p on (
  r.role_key in ('client_admin', 'system_administrator', 'inventory_manager',
    'inventory_executive', 'accessories_executive')
  and p.permission_key in ('accessories.view', 'accessories.manage')
) or (
  r.role_key in ('sales_consultant', 'team_manager', 'showroom_manager', 'gm_sales',
    'delivery_manager', 'delivery_executive')
  and p.permission_key = 'accessories.view'
) or (
  r.role_key = 'accessories_executive'
  and p.permission_key in ('booking.view', 'customer.view', 'inventory.stock_check',
    'inventory.view', 'document.upload', 'document.download')
)
where r.system_role
on conflict do nothing;

-- Permission checks on the accessory functions.
do $patch$
declare
  auth_block constant text :=
    '  if auth.uid() is null or current_organization_id is null then' || chr(10) ||
    '    raise exception using errcode = ''42501'', message = ''AUTHENTICATION_REQUIRED'';' || chr(10) ||
    '  end if;';
  function_name text;
  needed text;
  definition text;
  patched text;
begin
  foreach function_name in array array['add_booking_accessory', 'get_booking_accessories',
    'set_booking_accessory_status', 'get_accessories_catalog']
  loop
    needed := case when function_name in ('get_booking_accessories', 'get_accessories_catalog')
      then 'accessories.view' else 'accessories.manage' end;
    select pg_get_functiondef(p.oid) into definition
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = function_name;
    if position(auth_block in definition) = 0 then
      raise exception '% auth anchor not found', function_name;
    end if;
    patched := replace(definition, auth_block,
      '  if auth.uid() is null or current_organization_id is null' || chr(10) ||
      '    or not app_private.has_permission(current_organization_id, ''' || needed || ''') then' || chr(10) ||
      '    raise exception using errcode = ''42501'', message = ''ACCESSORIES_PERMISSION_REQUIRED'';' || chr(10) ||
      '  end if;');
    execute patched;
  end loop;

  definition := pg_get_functiondef(
    'public.upsert_accessory(uuid, text, text, text, numeric, integer, boolean, boolean)'::regprocedure);
  if position('''inventory.manage''' in definition) = 0 then
    raise exception 'upsert_accessory anchor not found';
  end if;
  execute replace(definition, '''inventory.manage''', '''accessories.manage''');
end;
$patch$;

-- Record scope on the booking for the booking-level functions.
do $patch$
declare
  definition text;
  anchor text;
begin
  definition := pg_get_functiondef('public.add_booking_accessory(uuid, uuid, integer, numeric)'::regprocedure);
  anchor := '      and b.organization_id = current_organization_id and b.deleted_at is null) then';
  if position(anchor in definition) = 0 then
    raise exception 'add_booking_accessory scope anchor not found';
  end if;
  execute replace(definition, anchor,
    '      and b.organization_id = current_organization_id and b.deleted_at is null' || chr(10) ||
    '      and app_private.can_access_record(b.organization_id, b.branch_id, b.team_id, b.assigned_user_id)) then');

  definition := pg_get_functiondef('public.get_booking_accessories(uuid)'::regprocedure);
  anchor := '  where ba.booking_id = target_booking_id and ba.organization_id = current_organization_id;';
  if position(anchor in definition) = 0 then
    raise exception 'get_booking_accessories scope anchor not found';
  end if;
  execute replace(definition, anchor,
    '  where ba.booking_id = target_booking_id and ba.organization_id = current_organization_id' || chr(10) ||
    '    and exists (select 1 from public.bookings b where b.id = ba.booking_id' || chr(10) ||
    '      and b.organization_id = current_organization_id' || chr(10) ||
    '      and app_private.can_access_record(b.organization_id, b.branch_id, b.team_id, b.assigned_user_id));');
end;
$patch$;
