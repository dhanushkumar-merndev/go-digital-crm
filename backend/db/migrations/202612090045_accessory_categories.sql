-- Accessory categories become a list each dealership can grow (owner request 2026-12-09).
-- Until now the five categories were fixed by a check on accessories.category.
--   accessory_categories        per organization; seeded with the five for every organization
--   accessories.category         must name an active category of the same organization (trigger)
--   get_accessory_categories()   the list, for the catalogue, filters and the accessory form
--   add_accessory_category(name) for holders of accessories.manage (Inventory Manager and
--                                Executive, Client Admin, ...); audited
--   master_data_requests kind CATEGORY, approved by accessories.manage, for everyone else.

create table if not exists public.accessory_categories (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  key text not null check (key ~ '^[A-Z0-9_]{2,40}$'),
  name text not null check (char_length(btrim(name)) between 2 and 40),
  sort_order integer not null default 100,
  active boolean not null default true,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (organization_id, key)
);
create unique index if not exists accessory_categories_org_name on public.accessory_categories (organization_id, lower(name));
alter table public.accessory_categories enable row level security;
drop policy if exists accessory_categories_read on public.accessory_categories;
create policy accessory_categories_read on public.accessory_categories for select to authenticated
  using (organization_id = app_private.current_tenant_organization());
revoke insert, update, delete on public.accessory_categories from authenticated, anon;
grant select on public.accessory_categories to authenticated;

insert into public.accessory_categories (organization_id, key, name, sort_order)
select organization_row.id, defaults.key, defaults.name, defaults.sort_order
from public.organizations organization_row
cross join (values ('EXTERIOR', 'Exterior', 10), ('INTERIOR', 'Interior', 20), ('ELECTRICAL', 'Electrical', 30),
                   ('CAR_CARE', 'Car care', 40), ('SAFETY_UTILITY', 'Safety & utility', 50)) defaults(key, name, sort_order)
on conflict (organization_id, key) do nothing;
-- Any category already used by an accessory stays valid.
insert into public.accessory_categories (organization_id, key, name)
select distinct accessory_row.organization_id, accessory_row.category, initcap(replace(lower(accessory_row.category), '_', ' '))
from public.accessories accessory_row
on conflict (organization_id, key) do nothing;

-- New organizations get the five as well.
create or replace function app_private.seed_accessory_categories()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.accessory_categories (organization_id, key, name, sort_order)
  values (new.id, 'EXTERIOR', 'Exterior', 10), (new.id, 'INTERIOR', 'Interior', 20),
         (new.id, 'ELECTRICAL', 'Electrical', 30), (new.id, 'CAR_CARE', 'Car care', 40),
         (new.id, 'SAFETY_UTILITY', 'Safety & utility', 50)
  on conflict (organization_id, key) do nothing;
  return new;
end;
$$;
drop trigger if exists organizations_seed_accessory_categories on public.organizations;
create trigger organizations_seed_accessory_categories
after insert on public.organizations
for each row execute function app_private.seed_accessory_categories();

alter table public.accessories drop constraint if exists accessories_category_check;
create or replace function app_private.check_accessory_category()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.accessory_categories category_row
                 where category_row.organization_id = new.organization_id
                   and category_row.key = new.category and category_row.active) then
    raise exception using errcode = '23514', message = 'ACCESSORY_CATEGORY_UNKNOWN';
  end if;
  return new;
end;
$$;
drop trigger if exists accessories_check_category on public.accessories;
create trigger accessories_check_category
before insert or update of category on public.accessories
for each row execute function app_private.check_accessory_category();

create or replace function public.get_accessory_categories()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null or organization is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  return jsonb_build_object(
    'can_add', app_private.has_permission(organization, 'accessories.manage'),
    'categories', coalesce((
      select jsonb_agg(jsonb_build_object('key', category_row.key, 'name', category_row.name)
        order by category_row.sort_order, category_row.name)
      from public.accessory_categories category_row
      where category_row.organization_id = organization and category_row.active), '[]'::jsonb));
end;
$$;

create or replace function public.add_accessory_category(target_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  clean_name text := btrim(regexp_replace(coalesce(target_name, ''), '\s+', ' ', 'g'));
  category_key text;
  category_row public.accessory_categories%rowtype;
begin
  if auth.uid() is null or organization is null
     or not app_private.has_permission(organization, 'accessories.manage') then
    raise exception using errcode = '42501', message = 'ACCESSORIES_PERMISSION_REQUIRED';
  end if;
  if char_length(clean_name) not between 2 and 40 then
    raise exception using errcode = '22023', message = 'ACCESSORY_CATEGORY_NAME_INVALID';
  end if;
  category_key := left(regexp_replace(upper(clean_name), '[^A-Z0-9]+', '_', 'g'), 40);
  category_key := trim(both '_' from category_key);
  if char_length(category_key) < 2 then
    raise exception using errcode = '22023', message = 'ACCESSORY_CATEGORY_NAME_INVALID';
  end if;
  select * into category_row from public.accessory_categories
  where organization_id = organization and (key = category_key or lower(name) = lower(clean_name));
  if found then
    if category_row.active then
      raise exception using errcode = '23505', message = 'ACCESSORY_CATEGORY_EXISTS';
    end if;
    update public.accessory_categories set active = true where id = category_row.id returning * into category_row;
  else
    insert into public.accessory_categories (organization_id, key, name, created_by)
    values (organization, category_key, clean_name, auth.uid())
    returning * into category_row;
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'accessory.category_added', 'accessory_category', category_row.id::text,
          jsonb_build_object('key', category_row.key, 'name', category_row.name));
  return jsonb_build_object('key', category_row.key, 'name', category_row.name);
end;
$$;

revoke all on function public.get_accessory_categories() from public, anon;
grant execute on function public.get_accessory_categories() to authenticated;
revoke all on function public.add_accessory_category(text) from public, anon;
grant execute on function public.add_accessory_category(text) to authenticated;
revoke all on function app_private.check_accessory_category() from public, anon, authenticated;
revoke all on function app_private.seed_accessory_categories() from public, anon, authenticated;

-- Requests: a CATEGORY kind for people who cannot add one themselves.
alter table public.master_data_requests drop constraint if exists master_data_requests_kind_check;
alter table public.master_data_requests add constraint master_data_requests_kind_check
  check (kind in ('COLOUR', 'MODEL', 'VARIANT', 'ACCESSORY', 'VEHICLE', 'CATEGORY'));

do $patch$
declare
  definition text;
  target text;
begin
  -- request_master_data: CATEGORY needs only a name; the existing accessory check moves to the table.
  definition := pg_get_functiondef('public.request_master_data(text, jsonb, text, text, uuid)'::regprocedure);
  if position('''CATEGORY''' in definition) = 0 then
    target := $o$'COLOUR', 'MODEL', 'VARIANT', 'ACCESSORY', 'VEHICLE') then$o$;
    if position(target in definition) = 0 then raise exception 'request kind anchor not found'; end if;
    definition := replace(definition, target, $n$'COLOUR', 'MODEL', 'VARIANT', 'ACCESSORY', 'VEHICLE', 'CATEGORY') then$n$);
    target := $o$  if kind_key = 'VEHICLE' then
    null; -- checked above$o$;
    if position(target in definition) = 0 then raise exception 'request vehicle anchor not found'; end if;
    definition := replace(definition, target, $n$  if kind_key = 'CATEGORY' then
    if exists (select 1 from public.accessory_categories where organization_id = organization
               and lower(name) = lower(item_name) and active) then
      raise exception using errcode = '23505', message = 'MASTER_DATA_ALREADY_EXISTS';
    end if;
  elsif kind_key = 'VEHICLE' then
    null; -- checked above$n$);
    target := $o$       or coalesce(target_values ->> 'category', '') not in ('EXTERIOR', 'INTERIOR', 'ELECTRICAL', 'CAR_CARE', 'SAFETY_UTILITY')$o$;
    if position(target in definition) > 0 then
      definition := replace(definition, target, $n$       or not exists (select 1 from public.accessory_categories where organization_id = organization
                      and key = coalesce(target_values ->> 'category', '') and active)$n$);
    end if;
    -- A category request is decided by accessories.manage, like an accessory.
    definition := replace(definition, $o$then 'accessories.manage' else 'integration.manage' end);$o$,
      $n$then 'accessories.manage' when kind_key = 'CATEGORY' then 'accessories.manage' else 'integration.manage' end);$n$);
    execute definition;
  end if;

  definition := pg_get_functiondef('app_private.can_decide_master_data(uuid, text)'::regprocedure);
  if position('''CATEGORY''' in definition) = 0 then
    definition := replace(definition, $o$case when target_kind = 'ACCESSORY'$o$, $n$case when target_kind in ('ACCESSORY', 'CATEGORY')$n$);
    execute definition;
  end if;

  definition := pg_get_functiondef('public.decide_master_data_request(uuid, bigint, text, text)'::regprocedure);
  if position('''CATEGORY''' in definition) = 0 then
    target := $o$    if request_row.kind = 'VEHICLE' then$o$;
    if position(target in definition) = 0 then raise exception 'decide anchor not found'; end if;
    definition := replace(definition, target, $n$    if request_row.kind = 'CATEGORY' then
      insert into public.accessory_categories (organization_id, key, name, created_by)
      values (organization,
        trim(both '_' from left(regexp_replace(upper(item_name), '[^A-Z0-9]+', '_', 'g'), 40)),
        item_name, auth.uid())
      on conflict (organization_id, key) do update set active = true
      returning id into item;
    elsif request_row.kind = 'VEHICLE' then$n$);
    execute definition;
  end if;

  -- Request list visibility: accessory approvers also see category requests.
  definition := pg_get_functiondef('public.get_master_data_request_page(text, integer, integer)'::regprocedure);
  if position('''CATEGORY''' in definition) = 0 then
    definition := replace(definition, $o$request_row.kind = 'ACCESSORY' and can_accessories$o$,
      $n$request_row.kind in ('ACCESSORY', 'CATEGORY') and can_accessories$n$);
    execute definition;
  end if;
end;
$patch$;

-- Saving an accessory checked inventory.manage, which no role holds, so Inventory Managers and
-- Executives were refused on "Add New Accessory". The catalogue permission is accessories.manage.
do $fix$
declare
  definition text := pg_get_functiondef('public.upsert_accessory(uuid, text, text, text, numeric, integer, boolean, boolean, uuid, boolean)'::regprocedure);
  target text := $o$      app_private.has_permission(current_organization_id, 'inventory.manage')
      or app_private.has_permission(current_organization_id, 'integration.manage')$o$;
begin
  if position('accessories.manage' in definition) = 0 then
    if position(target in definition) = 0 then raise exception 'upsert_accessory anchor not found'; end if;
    execute replace(definition, target, $n$      app_private.has_permission(current_organization_id, 'accessories.manage')
      or app_private.has_permission(current_organization_id, 'inventory.manage')
      or app_private.has_permission(current_organization_id, 'integration.manage')$n$);
  end if;
end;
$fix$;
