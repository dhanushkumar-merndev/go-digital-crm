-- Arrival check (owner decision 2026-12-08): every sales car that arrives (intake, stock order
-- receipt, accepted transfer) gets an open check. Inventory goes over the car item by item,
-- with photos for damage:
--   all items fine  -> PASSED; an INCOMING car becomes AVAILABLE (received now if not recorded)
--   any item damaged -> DAMAGED; an AVAILABLE / INCOMING car goes On hold with the reason
-- Separate from the Delivery desk's pre-delivery inspection (pdi_inspections).

create table if not exists public.stock_arrival_checks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid not null references public.branches(id),
  stock_unit_id uuid not null references public.stock_units(id),
  source text not null check (source in ('INTAKE', 'ORDER', 'TRANSFER', 'MANUAL')),
  status text not null default 'PENDING' check (status in ('PENDING', 'PASSED', 'DAMAGED')),
  items jsonb not null default '[]'::jsonb,
  notes text check (notes is null or char_length(notes) <= 1000),
  inspected_by uuid references public.profiles(id),
  inspected_at timestamptz,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists stock_arrival_checks_one_open
  on public.stock_arrival_checks (stock_unit_id) where status = 'PENDING';
create index if not exists stock_arrival_checks_org_status_idx
  on public.stock_arrival_checks (organization_id, status, created_at desc);
alter table public.stock_arrival_checks enable row level security;
drop policy if exists stock_arrival_checks_read on public.stock_arrival_checks;
create policy stock_arrival_checks_read on public.stock_arrival_checks for select to authenticated
  using (app_private.has_permission(organization_id, 'inventory.view')
         and app_private.can_access_branch(organization_id, branch_id));
revoke insert, update, delete on public.stock_arrival_checks from authenticated, anon;
grant select on public.stock_arrival_checks to authenticated;

create or replace function app_private.open_arrival_check(
  target_unit uuid, target_organization uuid, target_branch uuid, target_source text
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.stock_arrival_checks (organization_id, branch_id, stock_unit_id, source)
  values (target_organization, target_branch, target_unit, target_source)
  on conflict (stock_unit_id) where status = 'PENDING' do nothing;
$$;

create or replace function app_private.arrival_check_on_intake()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.stock_class = 'SALE' and new.deleted_at is null then
    perform app_private.open_arrival_check(new.id, new.organization_id, new.branch_id,
      case when new.stock_order_id is not null then 'ORDER' else 'INTAKE' end);
  end if;
  return new;
end;
$$;
drop trigger if exists stock_units_arrival_check on public.stock_units;
create trigger stock_units_arrival_check
after insert on public.stock_units
for each row execute function app_private.arrival_check_on_intake();

create or replace function app_private.arrival_check_on_transfer()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'RECEIVED' and old.status is distinct from 'RECEIVED' then
    perform app_private.open_arrival_check(new.stock_unit_id, new.organization_id, new.to_branch_id, 'TRANSFER');
  end if;
  return new;
end;
$$;
drop trigger if exists stock_transfers_arrival_check on public.stock_transfers;
create trigger stock_transfers_arrival_check
after update of status on public.stock_transfers
for each row execute function app_private.arrival_check_on_transfer();

create or replace function public.get_arrival_check_page(
  target_view text default 'PENDING',
  target_branch_id uuid default null,
  target_search text default '',
  page_number integer default 1,
  page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.view');
  view_key text := upper(coalesce(target_view, 'PENDING'));
  search_text text := lower(btrim(coalesce(target_search, '')));
  branch_ids uuid[];
begin
  if view_key not in ('PENDING', 'DAMAGED', 'PASSED', 'ALL') then
    raise exception using errcode = '22023', message = 'INVALID_ARRIVAL_VIEW';
  end if;
  if page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_PAGINATION';
  end if;
  select coalesce(array_agg(branch_row.id), array[]::uuid[]) into branch_ids
  from public.branches branch_row
  where branch_row.organization_id = organization and branch_row.deleted_at is null
    and (target_branch_id is null or branch_row.id = target_branch_id)
    and app_private.can_access_branch(organization, branch_row.id);
  return (
    with scoped as materialized (
      select check_row.*, unit_row.vin, unit_row.color, unit_row.status as car_status,
        unit_row.version as car_version,
        model_row.name || ' ' || variant_row.name as vehicle, branch_row.name as branch_name,
        inspector.full_name as inspected_by_name,
        app_private.vehicle_cover_image_id(model_row.catalog_entry_id) as cover_image_id,
        unit_row.photo_object_file_id
      from public.stock_arrival_checks check_row
      join public.stock_units unit_row on unit_row.id = check_row.stock_unit_id and unit_row.deleted_at is null
      join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
      join public.vehicle_models model_row on model_row.id = variant_row.model_id
      join public.branches branch_row on branch_row.id = check_row.branch_id
      left join public.profiles inspector on inspector.id = check_row.inspected_by
      where check_row.organization_id = organization and check_row.branch_id = any(branch_ids)
        and (search_text = '' or lower(unit_row.vin) like '%' || search_text || '%'
             or lower(model_row.name || ' ' || variant_row.name) like '%' || search_text || '%')
    ), filtered as (
      select * from scoped where view_key = 'ALL' or status = view_key
    )
    select jsonb_build_object(
      'total', (select count(*) from filtered),
      'counts', jsonb_build_object(
        'PENDING', (select count(*) from scoped where status = 'PENDING'),
        'DAMAGED', (select count(*) from scoped where status = 'DAMAGED'),
        'PASSED', (select count(*) from scoped where status = 'PASSED'),
        'ALL', (select count(*) from scoped)),
      'rows', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', page_row.id, 'version', page_row.version, 'status', page_row.status,
          'source', page_row.source, 'stock_unit_id', page_row.stock_unit_id, 'vin', page_row.vin,
          'vehicle', page_row.vehicle, 'color', page_row.color, 'branch_name', page_row.branch_name,
          'car_status', page_row.car_status, 'items', page_row.items, 'notes', page_row.notes,
          'created_at', page_row.created_at, 'inspected_at', page_row.inspected_at,
          'inspected_by_name', page_row.inspected_by_name, 'cover_image_id', page_row.cover_image_id,
          'photo_object_file_id', page_row.photo_object_file_id,
          'damaged_items', (select count(*) from jsonb_array_elements(page_row.items) item
                            where (item ->> 'ok')::boolean is false))
          order by page_row.created_at desc, page_row.id)
        from (select * from filtered order by created_at desc, id
              limit page_size offset (page_number - 1) * page_size) page_row), '[]'::jsonb)
    )
  );
end;
$$;

create or replace function public.complete_arrival_check(
  target_check_id uuid,
  expected_version bigint,
  target_items jsonb,
  target_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  check_row public.stock_arrival_checks%rowtype;
  unit_row public.stock_units%rowtype;
  damaged text[];
  outcome text;
  next_status text;
begin
  select * into check_row from public.stock_arrival_checks where id = target_check_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'ARRIVAL_CHECK_NOT_FOUND';
  end if;
  if not app_private.has_permission(check_row.organization_id, 'inventory.update')
     or not app_private.can_access_branch(check_row.organization_id, check_row.branch_id) then
    raise exception using errcode = '42501', message = 'INVENTORY_UPDATE_PERMISSION_REQUIRED';
  end if;
  if check_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'ARRIVAL_CHECK_VERSION_CONFLICT';
  end if;
  if check_row.status <> 'PENDING' then
    raise exception using errcode = '22023', message = 'ARRIVAL_CHECK_CLOSED';
  end if;
  if jsonb_typeof(target_items) <> 'array' or jsonb_array_length(target_items) = 0
     or exists (select 1 from jsonb_array_elements(target_items) item
                where item ->> 'label' is null or jsonb_typeof(item -> 'ok') <> 'boolean') then
    raise exception using errcode = '22023', message = 'ARRIVAL_CHECK_ITEMS_REQUIRED';
  end if;
  if exists (select 1 from jsonb_array_elements(target_items) item
             where (item ->> 'ok')::boolean is false and char_length(btrim(coalesce(item ->> 'note', ''))) < 3) then
    raise exception using errcode = '22023', message = 'ARRIVAL_DAMAGE_NOTE_REQUIRED';
  end if;
  select array_agg(item ->> 'label') into damaged
  from jsonb_array_elements(target_items) item where (item ->> 'ok')::boolean is false;
  outcome := case when damaged is null then 'PASSED' else 'DAMAGED' end;

  update public.stock_arrival_checks
  set status = outcome, items = target_items, notes = nullif(btrim(coalesce(target_notes, '')), ''),
      inspected_by = auth.uid(), inspected_at = now(), version = version + 1, updated_at = now()
  where id = check_row.id
  returning * into check_row;

  select * into unit_row from public.stock_units where id = check_row.stock_unit_id for update;
  next_status := case
    when outcome = 'DAMAGED' and unit_row.status in ('AVAILABLE', 'INCOMING') then 'HOLD'
    when outcome = 'PASSED' and unit_row.status = 'INCOMING' then 'AVAILABLE'
    else null end;
  if next_status is not null then
    update public.stock_units
    set status = next_status,
        hold_reason = case when next_status = 'HOLD' then 'Arrival damage: ' || array_to_string(damaged, ', ') else hold_reason end,
        received_at = case when next_status = 'AVAILABLE' then coalesce(received_at, now()) else received_at end,
        updated_by = auth.uid(), updated_at = now(), version = version + 1
    where id = unit_row.id;
    insert into public.stock_movements (organization_id, stock_unit_id, from_branch_id, to_branch_id, movement_type, reason, moved_by)
    values (unit_row.organization_id, unit_row.id, unit_row.branch_id, unit_row.branch_id, 'STATUS_CHANGE',
            case when next_status = 'HOLD' then 'Arrival check found damage: ' || array_to_string(damaged, ', ')
                 else 'Arrival check passed' end || ' (' || unit_row.status || ' to ' || next_status || ')', auth.uid());
  end if;

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (check_row.organization_id, auth.uid(), 'inventory.arrival_checked', 'stock_unit', unit_row.id::text,
          check_row.branch_id, jsonb_build_object('vin', unit_row.vin, 'outcome', outcome,
            'damaged', to_jsonb(coalesce(damaged, array[]::text[])), 'car_status', coalesce(next_status, unit_row.status)));
  return jsonb_build_object('id', check_row.id, 'status', outcome, 'car_status', coalesce(next_status, unit_row.status));
end;
$$;

revoke all on function app_private.open_arrival_check(uuid, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.get_arrival_check_page(text, uuid, text, integer, integer) from public, anon;
grant execute on function public.get_arrival_check_page(text, uuid, text, integer, integer) to authenticated;
revoke all on function public.complete_arrival_check(uuid, bigint, jsonb, text) from public, anon;
grant execute on function public.complete_arrival_check(uuid, bigint, jsonb, text) to authenticated;
