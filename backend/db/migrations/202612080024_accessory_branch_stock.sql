-- Accessories: stock per branch, a movement log, and the fitment ("to fit") queue
-- (AGENTS.md §54.7 §46 accessories, Inventory plan step 7).
--
--   accessory_branch_stock      quantity and reorder level per accessory per branch
--   accessory_stock_movements   RECEIVED / FITTED / RETURNED / ADJUSTED, signed quantity
--   booking_accessories         ORDERED → ALLOCATED (reserves) → FITTED (uses stock);
--                               CANCELLED before fitting releases it, after fitting returns it
--   accessories.stock_quantity  kept equal to the sum over branches (the catalogue reads it)
-- A cancelled booking cancels its accessories that are not fitted yet.

create table if not exists public.accessory_branch_stock (
  accessory_id uuid not null references public.accessories(id),
  branch_id uuid not null references public.branches(id),
  organization_id uuid not null references public.organizations(id),
  quantity integer not null default 0 check (quantity >= 0),
  reorder_level integer not null default 3 check (reorder_level between 0 and 10000),
  version integer not null default 1 check (version > 0),
  updated_at timestamptz not null default now(),
  primary key (accessory_id, branch_id)
);
create index if not exists accessory_branch_stock_branch_idx on public.accessory_branch_stock (organization_id, branch_id);

create table if not exists public.accessory_stock_movements (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  accessory_id uuid not null references public.accessories(id),
  branch_id uuid not null references public.branches(id),
  movement_type text not null check (movement_type in ('RECEIVED', 'FITTED', 'RETURNED', 'ADJUSTED')),
  quantity_change integer not null check (quantity_change <> 0),
  quantity_after integer not null check (quantity_after >= 0),
  booking_accessory_id uuid references public.booking_accessories(id),
  reason text check (reason is null or char_length(reason) <= 500),
  actor_id uuid references public.profiles(id),
  created_at timestamptz not null default now()
);
create index if not exists accessory_stock_movements_idx on public.accessory_stock_movements (organization_id, branch_id, created_at desc);

alter table public.accessory_branch_stock enable row level security;
alter table public.accessory_stock_movements enable row level security;
revoke all on table public.accessory_branch_stock, public.accessory_stock_movements from anon, authenticated;
grant select on table public.accessory_branch_stock, public.accessory_stock_movements to authenticated;
drop policy if exists accessory_branch_stock_read on public.accessory_branch_stock;
create policy accessory_branch_stock_read on public.accessory_branch_stock for select to authenticated
using (organization_id = app_private.current_tenant_organization()
       and app_private.has_permission(organization_id, 'accessories.view')
       and app_private.can_access_branch(organization_id, branch_id));
drop policy if exists accessory_stock_movements_read on public.accessory_stock_movements;
create policy accessory_stock_movements_read on public.accessory_stock_movements for select to authenticated
using (organization_id = app_private.current_tenant_organization()
       and app_private.has_permission(organization_id, 'accessories.view')
       and app_private.can_access_branch(organization_id, branch_id));

-- A fitted accessory can be cancelled (returned); ORDERED / ALLOCATED can be cancelled too.
alter table public.booking_accessories add column if not exists cancelled_at timestamptz;
alter table public.booking_accessories add column if not exists version integer not null default 1;
do $status$
declare
  constraint_name text;
begin
  select conname into constraint_name from pg_constraint
  where conrelid = 'public.booking_accessories'::regclass and contype = 'c'
    and pg_get_constraintdef(oid) like '%ORDERED%ALLOCATED%FITTED%' and pg_get_constraintdef(oid) not like '%CANCELLED%';
  if constraint_name is not null then
    execute format('alter table public.booking_accessories drop constraint %I', constraint_name);
    alter table public.booking_accessories add constraint booking_accessories_status_check
      check (status in ('ORDERED', 'ALLOCATED', 'FITTED', 'CANCELLED'));
  end if;
end;
$status$;

-- accessories.stock_quantity follows the branch totals.
create or replace function app_private.sync_accessory_total_stock()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target uuid := coalesce(new.accessory_id, old.accessory_id);
begin
  update public.accessories set stock_quantity = coalesce((
      select sum(quantity) from public.accessory_branch_stock where accessory_id = target), 0),
    updated_at = now()
  where id = target;
  return null;
end;
$$;
drop trigger if exists accessory_branch_stock_sync_total on public.accessory_branch_stock;
create trigger accessory_branch_stock_sync_total
after insert or update or delete on public.accessory_branch_stock
for each row execute function app_private.sync_accessory_total_stock();

-- Opening stock typed in the catalogue lands in the dealership's first branch.
create or replace function app_private.seed_accessory_opening_stock()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  first_branch uuid;
begin
  if new.stock_quantity <= 0 then
    return null;
  end if;
  select id into first_branch from public.branches
  where organization_id = new.organization_id and deleted_at is null order by created_at, id limit 1;
  if first_branch is null then
    return null;
  end if;
  insert into public.accessory_branch_stock (accessory_id, branch_id, organization_id, quantity)
  values (new.id, first_branch, new.organization_id, new.stock_quantity)
  on conflict (accessory_id, branch_id) do nothing;
  insert into public.accessory_stock_movements (organization_id, accessory_id, branch_id, movement_type,
    quantity_change, quantity_after, reason, actor_id)
  values (new.organization_id, new.id, first_branch, 'RECEIVED', new.stock_quantity, new.stock_quantity,
    'Opening stock', auth.uid());
  return null;
end;
$$;
drop trigger if exists accessories_opening_stock on public.accessories;
create trigger accessories_opening_stock
after insert on public.accessories
for each row execute function app_private.seed_accessory_opening_stock();

-- Back-fill: existing totals become the first branch's stock.
insert into public.accessory_branch_stock (accessory_id, branch_id, organization_id, quantity)
select accessory_row.id, first_branch.id, accessory_row.organization_id, accessory_row.stock_quantity
from public.accessories accessory_row
cross join lateral (
  select id from public.branches where organization_id = accessory_row.organization_id and deleted_at is null
  order by created_at, id limit 1) first_branch
where accessory_row.stock_quantity > 0
on conflict (accessory_id, branch_id) do nothing;

-- The catalogue form no longer overwrites stock on edit; stock moves through branch stock.
do $patch$
declare
  definition text := pg_get_functiondef('public.upsert_accessory(uuid, text, text, text, numeric, integer, boolean, boolean, uuid, boolean)'::regprocedure);
  old_text text := $o$      stock_quantity = target_stock,$o$;
begin
  if position(old_text in definition) = 0 then
    if position('stock_quantity = stock_quantity' in definition) > 0 then
      return;
    end if;
    raise exception 'upsert_accessory anchor not found: stock edit not removed';
  end if;
  execute replace(definition, old_text, $n$      stock_quantity = stock_quantity,$n$);
end;
$patch$;

create or replace function app_private.lock_accessory_branch_stock(organization uuid, target_accessory uuid, target_branch uuid)
returns public.accessory_branch_stock
language plpgsql
security definer
set search_path = ''
as $$
declare
  stock_row public.accessory_branch_stock%rowtype;
begin
  insert into public.accessory_branch_stock (accessory_id, branch_id, organization_id, quantity)
  values (target_accessory, target_branch, organization, 0)
  on conflict (accessory_id, branch_id) do nothing;
  select * into stock_row from public.accessory_branch_stock
  where accessory_id = target_accessory and branch_id = target_branch for update;
  return stock_row;
end;
$$;

-- RECEIVE adds stock; ADJUST changes it by a signed amount (stock count, damage) with a reason.
create or replace function public.adjust_accessory_stock(
  target_accessory_id uuid, target_branch_id uuid, target_kind text, target_quantity integer,
  target_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  kind text := upper(coalesce(target_kind, ''));
  stock_row public.accessory_branch_stock%rowtype;
  new_quantity integer;
begin
  if auth.uid() is null or organization is null or not app_private.has_permission(organization, 'accessories.manage') then
    raise exception using errcode = '42501', message = 'ACCESSORIES_PERMISSION_REQUIRED';
  end if;
  if not app_private.can_access_branch(organization, target_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  if not exists (select 1 from public.accessories where id = target_accessory_id and organization_id = organization) then
    raise exception using errcode = 'P0002', message = 'ACCESSORY_NOT_FOUND';
  end if;
  if kind not in ('RECEIVE', 'ADJUST') or target_quantity is null or target_quantity = 0
     or (kind = 'RECEIVE' and target_quantity < 0) or abs(target_quantity) > 10000 then
    raise exception using errcode = '22023', message = 'ACCESSORY_QUANTITY_INVALID';
  end if;
  if kind = 'ADJUST' and char_length(btrim(coalesce(target_reason, ''))) < 5 then
    raise exception using errcode = '22023', message = 'ACCESSORY_REASON_REQUIRED';
  end if;
  stock_row := app_private.lock_accessory_branch_stock(organization, target_accessory_id, target_branch_id);
  new_quantity := stock_row.quantity + target_quantity;
  if new_quantity < 0 then
    raise exception using errcode = '22023', message = 'ACCESSORY_STOCK_WOULD_GO_NEGATIVE';
  end if;
  update public.accessory_branch_stock set quantity = new_quantity, version = version + 1, updated_at = now()
  where accessory_id = target_accessory_id and branch_id = target_branch_id;
  insert into public.accessory_stock_movements (organization_id, accessory_id, branch_id, movement_type,
    quantity_change, quantity_after, reason, actor_id)
  values (organization, target_accessory_id, target_branch_id,
    case when kind = 'RECEIVE' then 'RECEIVED' else 'ADJUSTED' end, target_quantity, new_quantity,
    nullif(btrim(coalesce(target_reason, '')), ''), auth.uid());
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'accessory.stock_' || lower(kind) || 'ed', 'accessory', target_accessory_id::text,
    target_branch_id, jsonb_build_object('quantity_change', target_quantity, 'quantity_after', new_quantity,
      'reason', nullif(btrim(coalesce(target_reason, '')), '')));
  return jsonb_build_object('quantity', new_quantity);
end;
$$;

create or replace function public.set_accessory_reorder_level(
  target_accessory_id uuid, target_branch_id uuid, target_level integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null or organization is null or not app_private.has_permission(organization, 'accessories.manage') then
    raise exception using errcode = '42501', message = 'ACCESSORIES_PERMISSION_REQUIRED';
  end if;
  if not app_private.can_access_branch(organization, target_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  if target_level is null or target_level not between 0 and 10000 then
    raise exception using errcode = '22023', message = 'ACCESSORY_REORDER_LEVEL_INVALID';
  end if;
  perform app_private.lock_accessory_branch_stock(organization, target_accessory_id, target_branch_id);
  update public.accessory_branch_stock set reorder_level = target_level, version = version + 1, updated_at = now()
  where accessory_id = target_accessory_id and branch_id = target_branch_id;
  return jsonb_build_object('reorder_level', target_level);
end;
$$;

-- ALLOCATE (reserve) · FIT (use stock) · CANCEL (release, or return if it was fitted).
create or replace function public.update_booking_accessory_fitment(
  target_booking_accessory_id uuid, expected_version integer, target_action text, target_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  action_key text := upper(coalesce(target_action, ''));
  item_row public.booking_accessories%rowtype;
  booking_row public.bookings%rowtype;
  stock_row public.accessory_branch_stock%rowtype;
  reserved integer;
  new_status text;
  new_quantity integer;
begin
  if auth.uid() is null or organization is null or not app_private.has_permission(organization, 'accessories.manage') then
    raise exception using errcode = '42501', message = 'ACCESSORIES_PERMISSION_REQUIRED';
  end if;
  select * into item_row from public.booking_accessories
  where id = target_booking_accessory_id and organization_id = organization for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'BOOKING_ACCESSORY_NOT_FOUND';
  end if;
  select * into booking_row from public.bookings where id = item_row.booking_id;
  if not app_private.can_access_branch(organization, booking_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'BOOKING_ACCESSORY_NOT_FOUND';
  end if;
  if item_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'BOOKING_ACCESSORY_VERSION_CONFLICT';
  end if;
  stock_row := app_private.lock_accessory_branch_stock(organization, item_row.accessory_id, booking_row.branch_id);
  select coalesce(sum(quantity), 0) into reserved from public.booking_accessories reserved_row
  join public.bookings reserved_booking on reserved_booking.id = reserved_row.booking_id
  where reserved_row.accessory_id = item_row.accessory_id and reserved_row.status = 'ALLOCATED'
    and reserved_booking.branch_id = booking_row.branch_id and reserved_row.id <> item_row.id;
  new_quantity := stock_row.quantity;

  if action_key = 'ALLOCATE' then
    if item_row.status <> 'ORDERED' then
      raise exception using errcode = '22023', message = 'ACCESSORY_NOT_ORDERED';
    end if;
    if stock_row.quantity - reserved < item_row.quantity then
      raise exception using errcode = '22023', message = 'ACCESSORY_NOT_ENOUGH_STOCK';
    end if;
    new_status := 'ALLOCATED';
  elsif action_key = 'FIT' then
    if item_row.status not in ('ORDERED', 'ALLOCATED') then
      raise exception using errcode = '22023', message = 'ACCESSORY_NOT_OPEN';
    end if;
    -- `reserved` excludes this item, so its own reservation counts towards fitting it.
    if stock_row.quantity - reserved < item_row.quantity then
      raise exception using errcode = '22023', message = 'ACCESSORY_NOT_ENOUGH_STOCK';
    end if;
    new_quantity := stock_row.quantity - item_row.quantity;
    new_status := 'FITTED';
  elsif action_key = 'CANCEL' then
    if item_row.status = 'CANCELLED' then
      raise exception using errcode = '22023', message = 'ACCESSORY_ALREADY_CANCELLED';
    end if;
    if char_length(btrim(coalesce(target_reason, ''))) < 5 then
      raise exception using errcode = '22023', message = 'ACCESSORY_REASON_REQUIRED';
    end if;
    if item_row.status = 'FITTED' then
      new_quantity := stock_row.quantity + item_row.quantity;
    end if;
    new_status := 'CANCELLED';
  else
    raise exception using errcode = '22023', message = 'ACCESSORY_ACTION_INVALID';
  end if;

  if new_quantity <> stock_row.quantity then
    update public.accessory_branch_stock set quantity = new_quantity, version = version + 1, updated_at = now()
    where accessory_id = item_row.accessory_id and branch_id = booking_row.branch_id;
    insert into public.accessory_stock_movements (organization_id, accessory_id, branch_id, movement_type,
      quantity_change, quantity_after, booking_accessory_id, reason, actor_id)
    values (organization, item_row.accessory_id, booking_row.branch_id,
      case when action_key = 'FIT' then 'FITTED' else 'RETURNED' end,
      new_quantity - stock_row.quantity, new_quantity, item_row.id,
      booking_row.booking_number || coalesce(': ' || nullif(btrim(coalesce(target_reason, '')), ''), ''), auth.uid());
  end if;
  update public.booking_accessories set status = new_status,
    fitted_by = case when new_status = 'FITTED' then auth.uid() when new_status = 'CANCELLED' then fitted_by else null end,
    fitted_at = case when new_status = 'FITTED' then now() when new_status = 'CANCELLED' then fitted_at else null end,
    cancelled_at = case when new_status = 'CANCELLED' then now() else null end,
    version = version + 1, updated_at = now()
  where id = item_row.id returning * into item_row;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'accessory.' || lower(action_key), 'booking_accessory', item_row.id::text,
    booking_row.branch_id, jsonb_build_object('booking_number', booking_row.booking_number,
      'accessory_id', item_row.accessory_id, 'quantity', item_row.quantity,
      'reason', nullif(btrim(coalesce(target_reason, '')), '')));
  return jsonb_build_object('id', item_row.id, 'status', item_row.status, 'version', item_row.version);
end;
$$;

-- The old status setter goes through the stock-aware path.
do $patch$
declare
  definition text := pg_get_functiondef('public.set_booking_accessory_status(uuid, text)'::regprocedure);
  old_text text := $o$  if status_val not in ('ORDERED', 'ALLOCATED', 'FITTED') then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_STATUS';
  end if;$o$;
  new_text text := $n$  if status_val not in ('ORDERED', 'ALLOCATED', 'FITTED') then
    raise exception using errcode = '22023', message = 'INVALID_ACCESSORY_STATUS';
  end if;
  if status_val in ('ALLOCATED', 'FITTED') then
    return public.update_booking_accessory_fitment(target_booking_accessory_id,
      (select version from public.booking_accessories where id = target_booking_accessory_id
         and organization_id = current_organization_id),
      case when status_val = 'ALLOCATED' then 'ALLOCATE' else 'FIT' end, null);
  end if;$n$;
begin
  if position('update_booking_accessory_fitment' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'set_booking_accessory_status anchor not found';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- A cancelled booking cancels its accessories that are not fitted yet (reservations released).
create or replace function app_private.cancel_booking_accessories()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'CANCELLED' and old.status is distinct from 'CANCELLED' then
    update public.booking_accessories set status = 'CANCELLED', cancelled_at = now(),
      version = version + 1, updated_at = now()
    where booking_id = new.id and status in ('ORDERED', 'ALLOCATED');
  end if;
  return null;
end;
$$;
drop trigger if exists bookings_cancel_accessories on public.bookings;
create trigger bookings_cancel_accessories
after update of status on public.bookings
for each row execute function app_private.cancel_booking_accessories();

-- Branch stock list.
create or replace function public.get_accessory_stock_page(
  target_branch_id uuid default null, target_search text default null, target_low_only boolean default false,
  page_number integer default 1, page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  search_text text := nullif(btrim(coalesce(target_search, '')), '');
  result jsonb;
begin
  if auth.uid() is null or organization is null or not app_private.has_permission(organization, 'accessories.view') then
    raise exception using errcode = '42501', message = 'ACCESSORIES_PERMISSION_REQUIRED';
  end if;
  if page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_PAGINATION';
  end if;
  with accessible as materialized (
    select branch_row.id, branch_row.name from public.branches branch_row
    where branch_row.organization_id = organization and branch_row.deleted_at is null
      and (target_branch_id is null or branch_row.id = target_branch_id)
      and app_private.can_access_branch(organization, branch_row.id)
  ), grid as materialized (
    select accessory_row.id as accessory_id, accessory_row.name, accessory_row.part_number,
      accessory_row.category, accessory_row.price, accessory_row.oem, accessory_row.image_object_file_id,
      accessible.id as branch_id, accessible.name as branch_name,
      coalesce(stock_row.quantity, 0) as quantity, coalesce(stock_row.reorder_level, 3) as reorder_level,
      (select coalesce(sum(item_row.quantity), 0) from public.booking_accessories item_row
       join public.bookings booking_row on booking_row.id = item_row.booking_id
       where item_row.accessory_id = accessory_row.id and item_row.status = 'ALLOCATED'
         and booking_row.branch_id = accessible.id) as reserved,
      (select coalesce(sum(item_row.quantity), 0) from public.booking_accessories item_row
       join public.bookings booking_row on booking_row.id = item_row.booking_id
       where item_row.accessory_id = accessory_row.id and item_row.status = 'ORDERED'
         and booking_row.branch_id = accessible.id) as on_order_for_bookings
    from public.accessories accessory_row
    cross join accessible
    left join public.accessory_branch_stock stock_row
      on stock_row.accessory_id = accessory_row.id and stock_row.branch_id = accessible.id
    where accessory_row.organization_id = organization and accessory_row.active
      and (search_text is null or accessory_row.name ilike '%' || search_text || '%'
           or accessory_row.part_number ilike '%' || search_text || '%')
  ), filtered as materialized (
    select grid.*, greatest(quantity - reserved, 0) as available,
      quantity <= reorder_level as is_low
    from grid where (not target_low_only or quantity <= reorder_level)
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'can_manage', app_private.has_permission(organization, 'accessories.manage'),
    'kpis', jsonb_build_object(
      'items', (select count(distinct accessory_id) from grid),
      'units', (select coalesce(sum(quantity), 0) from grid),
      'stock_value', (select coalesce(sum(quantity * price), 0) from grid),
      'low', (select count(*) from grid where quantity <= reorder_level and quantity > 0),
      'out', (select count(*) from grid where quantity = 0),
      'reserved', (select coalesce(sum(reserved), 0) from grid)),
    'rows', coalesce((
      select jsonb_agg(to_jsonb(page_row) order by page_row.is_low desc, page_row.name, page_row.branch_name)
      from (select * from filtered order by is_low desc, name, branch_name, accessory_id
            limit page_size offset (page_number - 1) * page_size) page_row), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

-- Fitment queue: accessories sold on bookings.
create or replace function public.get_accessory_fitment_page(
  target_view text default 'TO_FIT', target_branch_id uuid default null, target_search text default null,
  page_number integer default 1, page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  view_key text := upper(coalesce(target_view, 'TO_FIT'));
  search_text text := nullif(btrim(coalesce(target_search, '')), '');
  result jsonb;
begin
  if auth.uid() is null or organization is null or not app_private.has_permission(organization, 'accessories.view') then
    raise exception using errcode = '42501', message = 'ACCESSORIES_PERMISSION_REQUIRED';
  end if;
  if view_key not in ('TO_FIT', 'ORDERED', 'ALLOCATED', 'FITTED', 'CANCELLED', 'ALL') then
    raise exception using errcode = '22023', message = 'INVALID_FITMENT_VIEW';
  end if;
  if page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_PAGINATION';
  end if;
  with scoped as materialized (
    select item_row.id, item_row.version, item_row.status, item_row.quantity, item_row.unit_price,
      item_row.fitted_at, item_row.cancelled_at, item_row.created_at, item_row.accessory_id,
      accessory_row.name as accessory_name, accessory_row.part_number, accessory_row.image_object_file_id,
      booking_row.id as booking_id, booking_row.booking_number, booking_row.expected_delivery_date,
      booking_row.status as booking_status, booking_row.branch_id, branch_row.name as branch_name,
      customer_row.full_name as customer_name, fitter.full_name as fitted_by_name,
      (select unit_row.vin from public.stock_allocations allocation_row
       join public.stock_units unit_row on unit_row.id = allocation_row.stock_unit_id
       where allocation_row.booking_id = booking_row.id and allocation_row.status in ('RESERVED', 'ALLOCATED')
       order by allocation_row.allocated_at desc limit 1) as vin,
      coalesce((select quantity from public.accessory_branch_stock
                where accessory_id = item_row.accessory_id and branch_id = booking_row.branch_id), 0) as branch_quantity
    from public.booking_accessories item_row
    join public.accessories accessory_row on accessory_row.id = item_row.accessory_id
    join public.bookings booking_row on booking_row.id = item_row.booking_id and booking_row.deleted_at is null
    join public.branches branch_row on branch_row.id = booking_row.branch_id
    left join public.customers customer_row on customer_row.id = booking_row.customer_id
    left join public.profiles fitter on fitter.id = item_row.fitted_by
    where item_row.organization_id = organization
      and app_private.can_access_branch(organization, booking_row.branch_id)
      and (target_branch_id is null or booking_row.branch_id = target_branch_id)
      and (search_text is null or booking_row.booking_number ilike '%' || search_text || '%'
           or coalesce(customer_row.full_name, '') ilike '%' || search_text || '%'
           or accessory_row.name ilike '%' || search_text || '%')
  ), filtered as materialized (
    select * from scoped where case view_key
      when 'TO_FIT' then status in ('ORDERED', 'ALLOCATED')
      when 'ALL' then true
      else status = view_key end
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'can_manage', app_private.has_permission(organization, 'accessories.manage'),
    'counts', jsonb_build_object(
      'TO_FIT', (select count(*) from scoped where status in ('ORDERED', 'ALLOCATED')),
      'ORDERED', (select count(*) from scoped where status = 'ORDERED'),
      'ALLOCATED', (select count(*) from scoped where status = 'ALLOCATED'),
      'FITTED', (select count(*) from scoped where status = 'FITTED'),
      'CANCELLED', (select count(*) from scoped where status = 'CANCELLED'),
      'ALL', (select count(*) from scoped)),
    'kpis', jsonb_build_object(
      'fitted_30d', (select count(*) from scoped where status = 'FITTED' and fitted_at >= now() - interval '30 days'),
      'due_7d', (select count(*) from scoped where status in ('ORDERED', 'ALLOCATED')
                 and expected_delivery_date between current_date and current_date + 7),
      'overdue', (select count(*) from scoped where status in ('ORDERED', 'ALLOCATED')
                  and expected_delivery_date < current_date),
      'revenue_30d', (select coalesce(sum(quantity * unit_price), 0) from scoped
                      where status = 'FITTED' and fitted_at >= now() - interval '30 days')),
    'rows', coalesce((
      select jsonb_agg(to_jsonb(page_row) order by page_row.expected_delivery_date nulls last, page_row.created_at)
      from (select * from filtered order by expected_delivery_date nulls last, created_at, id
            limit page_size offset (page_number - 1) * page_size) page_row), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

create or replace function public.get_accessory_movement_page(
  target_branch_id uuid default null, target_search text default null,
  target_from date default null, target_to date default null,
  page_number integer default 1, page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  search_text text := nullif(btrim(coalesce(target_search, '')), '');
  result jsonb;
begin
  if auth.uid() is null or organization is null or not app_private.has_permission(organization, 'accessories.view') then
    raise exception using errcode = '42501', message = 'ACCESSORIES_PERMISSION_REQUIRED';
  end if;
  if page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_PAGINATION';
  end if;
  with filtered as materialized (
    select movement_row.id, movement_row.movement_type, movement_row.quantity_change, movement_row.quantity_after,
      movement_row.reason, movement_row.created_at, accessory_row.name as accessory_name,
      accessory_row.part_number, branch_row.name as branch_name, actor.full_name as actor_name
    from public.accessory_stock_movements movement_row
    join public.accessories accessory_row on accessory_row.id = movement_row.accessory_id
    join public.branches branch_row on branch_row.id = movement_row.branch_id
    left join public.profiles actor on actor.id = movement_row.actor_id
    where movement_row.organization_id = organization
      and app_private.can_access_branch(organization, movement_row.branch_id)
      and (target_branch_id is null or movement_row.branch_id = target_branch_id)
      and (search_text is null or accessory_row.name ilike '%' || search_text || '%'
           or accessory_row.part_number ilike '%' || search_text || '%'
           or coalesce(movement_row.reason, '') ilike '%' || search_text || '%')
      and (target_from is null or (movement_row.created_at at time zone 'Asia/Kolkata')::date >= target_from)
      and (target_to is null or (movement_row.created_at at time zone 'Asia/Kolkata')::date <= target_to)
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'rows', coalesce((select jsonb_agg(to_jsonb(page_row) order by page_row.created_at desc)
      from (select * from filtered order by created_at desc, id
            limit page_size offset (page_number - 1) * page_size) page_row), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

revoke all on function public.adjust_accessory_stock(uuid, uuid, text, integer, text) from public, anon;
revoke all on function public.set_accessory_reorder_level(uuid, uuid, integer) from public, anon;
revoke all on function public.update_booking_accessory_fitment(uuid, integer, text, text) from public, anon;
revoke all on function public.get_accessory_stock_page(uuid, text, boolean, integer, integer) from public, anon;
revoke all on function public.get_accessory_fitment_page(text, uuid, text, integer, integer) from public, anon;
revoke all on function public.get_accessory_movement_page(uuid, text, date, date, integer, integer) from public, anon;
grant execute on function public.adjust_accessory_stock(uuid, uuid, text, integer, text) to authenticated;
grant execute on function public.set_accessory_reorder_level(uuid, uuid, integer) to authenticated;
grant execute on function public.update_booking_accessory_fitment(uuid, integer, text, text) to authenticated;
grant execute on function public.get_accessory_stock_page(uuid, text, boolean, integer, integer) to authenticated;
grant execute on function public.get_accessory_fitment_page(text, uuid, text, integer, integer) to authenticated;
grant execute on function public.get_accessory_movement_page(uuid, text, date, date, integer, integer) to authenticated;
