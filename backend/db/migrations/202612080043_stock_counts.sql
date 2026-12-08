-- Monthly stock count (physical audit, owner decision 2026-12-08). The Inventory Manager starts a
-- count for one branch: every car that should be standing there (sales cars not delivered,
-- incoming or in transit excluded, plus active demo cars) becomes a line. Staff walk the yard
-- and tick Found or Missing; a VIN that is in the yard but not on the list is added as Extra.
-- Closing the count gives the mismatch report (missing, extra, and extras that belong to
-- another branch), and is audited. Nothing about the cars themselves changes automatically.

create table if not exists public.stock_counts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid not null references public.branches(id),
  status text not null default 'OPEN' check (status in ('OPEN', 'CLOSED')),
  started_by uuid not null references public.profiles(id),
  started_at timestamptz not null default now(),
  closed_by uuid references public.profiles(id),
  closed_at timestamptz,
  notes text check (notes is null or char_length(notes) <= 1000),
  version bigint not null default 1 check (version > 0)
);
create unique index if not exists stock_counts_one_open on public.stock_counts (branch_id) where status = 'OPEN';

create table if not exists public.stock_count_lines (
  id uuid primary key default gen_random_uuid(),
  count_id uuid not null references public.stock_counts(id),
  organization_id uuid not null references public.organizations(id),
  stock_unit_id uuid references public.stock_units(id),
  vin text not null,
  expected boolean not null,
  result text check (result is null or result in ('FOUND', 'MISSING', 'EXTRA')),
  note text check (note is null or char_length(note) <= 300),
  checked_by uuid references public.profiles(id),
  checked_at timestamptz
);
create index if not exists stock_count_lines_count_idx on public.stock_count_lines (count_id);
create unique index if not exists stock_count_lines_one_vin on public.stock_count_lines (count_id, upper(vin));

alter table public.stock_counts enable row level security;
alter table public.stock_count_lines enable row level security;
drop policy if exists stock_counts_read on public.stock_counts;
create policy stock_counts_read on public.stock_counts for select to authenticated
  using (app_private.has_permission(organization_id, 'inventory.view')
         and app_private.can_access_branch(organization_id, branch_id));
drop policy if exists stock_count_lines_read on public.stock_count_lines;
create policy stock_count_lines_read on public.stock_count_lines for select to authenticated
  using (exists (select 1 from public.stock_counts count_row where count_row.id = count_id
                 and app_private.has_permission(count_row.organization_id, 'inventory.view')
                 and app_private.can_access_branch(count_row.organization_id, count_row.branch_id)));
revoke insert, update, delete on public.stock_counts, public.stock_count_lines from authenticated, anon;
grant select on public.stock_counts, public.stock_count_lines to authenticated;

create or replace function public.start_stock_count(target_branch_id uuid, target_notes text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.update');
  count_row public.stock_counts%rowtype;
begin
  if not app_private.is_inventory_lead(organization) then
    raise exception using errcode = '42501', message = 'INVENTORY_LEAD_REQUIRED';
  end if;
  if not app_private.can_access_branch(organization, target_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  if exists (select 1 from public.stock_counts where branch_id = target_branch_id and status = 'OPEN') then
    raise exception using errcode = '22023', message = 'STOCK_COUNT_ALREADY_OPEN';
  end if;
  insert into public.stock_counts (organization_id, branch_id, started_by, notes)
  values (organization, target_branch_id, auth.uid(), nullif(btrim(coalesce(target_notes, '')), ''))
  returning * into count_row;
  insert into public.stock_count_lines (count_id, organization_id, stock_unit_id, vin, expected)
  select count_row.id, organization, unit_row.id, unit_row.vin, true
  from public.stock_units unit_row
  left join public.test_drive_fleet_vehicles fleet_row on fleet_row.stock_unit_id = unit_row.id
  where unit_row.organization_id = organization and unit_row.branch_id = target_branch_id
    and unit_row.deleted_at is null
    and ((unit_row.stock_class = 'SALE' and unit_row.status in ('AVAILABLE', 'RESERVED', 'ALLOCATED', 'HOLD', 'READY_FOR_DELIVERY'))
         or (unit_row.stock_class = 'TEST_DRIVE' and fleet_row.retired_at is null));
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'inventory.stock_count_started', 'stock_count', count_row.id::text, target_branch_id,
          jsonb_build_object('expected', (select count(*) from public.stock_count_lines where count_id = count_row.id)));
  return jsonb_build_object('id', count_row.id);
end;
$$;

create or replace function public.mark_stock_count_line(
  target_count_id uuid,
  target_vin text,
  target_result text,
  target_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  count_row public.stock_counts%rowtype;
  result_key text := upper(btrim(coalesce(target_result, '')));
  vin_key text := upper(regexp_replace(coalesce(target_vin, ''), '[^A-Za-z0-9]', '', 'g'));
  line_row public.stock_count_lines%rowtype;
begin
  select * into count_row from public.stock_counts where id = target_count_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'STOCK_COUNT_NOT_FOUND';
  end if;
  if not app_private.has_permission(count_row.organization_id, 'inventory.update')
     or not app_private.can_access_branch(count_row.organization_id, count_row.branch_id) then
    raise exception using errcode = '42501', message = 'INVENTORY_UPDATE_PERMISSION_REQUIRED';
  end if;
  if count_row.status <> 'OPEN' then
    raise exception using errcode = '22023', message = 'STOCK_COUNT_CLOSED';
  end if;
  if result_key not in ('FOUND', 'MISSING', 'CLEAR') or char_length(vin_key) < 6 then
    raise exception using errcode = '22023', message = 'STOCK_COUNT_LINE_INVALID';
  end if;
  select * into line_row from public.stock_count_lines
  where count_id = count_row.id and upper(vin) = vin_key for update;
  if found then
    update public.stock_count_lines
    set result = case when result_key = 'CLEAR' then null when expected then result_key else 'EXTRA' end,
        note = nullif(btrim(coalesce(target_note, '')), ''),
        checked_by = case when result_key = 'CLEAR' then null else auth.uid() end,
        checked_at = case when result_key = 'CLEAR' then null else now() end
    where id = line_row.id
    returning * into line_row;
  elsif result_key = 'FOUND' then
    -- A car standing in the yard that is not on the list.
    insert into public.stock_count_lines (count_id, organization_id, stock_unit_id, vin, expected, result, note, checked_by, checked_at)
    values (count_row.id, count_row.organization_id,
            (select id from public.stock_units where organization_id = count_row.organization_id
               and upper(vin) = vin_key and deleted_at is null limit 1),
            vin_key, false, 'EXTRA', nullif(btrim(coalesce(target_note, '')), ''), auth.uid(), now())
    returning * into line_row;
  else
    raise exception using errcode = '22023', message = 'STOCK_COUNT_VIN_NOT_LISTED';
  end if;
  return jsonb_build_object('id', line_row.id, 'result', line_row.result, 'expected', line_row.expected);
end;
$$;

create or replace function public.close_stock_count(target_count_id uuid, expected_version bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  count_row public.stock_counts%rowtype;
  summary jsonb;
begin
  select * into count_row from public.stock_counts where id = target_count_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'STOCK_COUNT_NOT_FOUND';
  end if;
  if not app_private.is_inventory_lead(count_row.organization_id)
     or not app_private.can_access_branch(count_row.organization_id, count_row.branch_id) then
    raise exception using errcode = '42501', message = 'INVENTORY_LEAD_REQUIRED';
  end if;
  if count_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'STOCK_COUNT_VERSION_CONFLICT';
  end if;
  if count_row.status <> 'OPEN' then
    raise exception using errcode = '22023', message = 'STOCK_COUNT_CLOSED';
  end if;
  -- Anything not ticked by closing time counts as missing.
  update public.stock_count_lines set result = 'MISSING', checked_at = now(), checked_by = auth.uid(),
         note = coalesce(note, 'Not ticked when the count was closed')
  where count_id = count_row.id and expected and result is null;
  update public.stock_counts set status = 'CLOSED', closed_by = auth.uid(), closed_at = now(), version = version + 1
  where id = count_row.id;
  select jsonb_build_object(
    'expected', count(*) filter (where expected),
    'found', count(*) filter (where result = 'FOUND'),
    'missing', count(*) filter (where result = 'MISSING'),
    'extra', count(*) filter (where result = 'EXTRA')) into summary
  from public.stock_count_lines where count_id = count_row.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (count_row.organization_id, auth.uid(), 'inventory.stock_count_closed', 'stock_count', count_row.id::text,
          count_row.branch_id, summary);
  return summary;
end;
$$;

create or replace function public.get_stock_count(target_branch_id uuid default null, target_count_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.view');
  count_row public.stock_counts%rowtype;
begin
  if target_count_id is not null then
    select * into count_row from public.stock_counts where id = target_count_id and organization_id = organization;
  else
    select * into count_row from public.stock_counts
    where organization_id = organization and status = 'OPEN'
      and (target_branch_id is null or branch_id = target_branch_id)
      and app_private.can_access_branch(organization, branch_id)
    order by started_at desc limit 1;
  end if;
  return jsonb_build_object(
    'is_lead', app_private.is_inventory_lead(organization),
    'count', case when count_row.id is null or not app_private.can_access_branch(organization, count_row.branch_id) then null
      else jsonb_build_object(
        'id', count_row.id, 'version', count_row.version, 'status', count_row.status,
        'branch_id', count_row.branch_id,
        'branch_name', (select name from public.branches where id = count_row.branch_id),
        'started_at', count_row.started_at,
        'started_by_name', (select full_name from public.profiles where id = count_row.started_by),
        'closed_at', count_row.closed_at,
        'lines', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', line_row.id, 'vin', line_row.vin, 'expected', line_row.expected, 'result', line_row.result,
            'note', line_row.note, 'checked_at', line_row.checked_at,
            'vehicle', model_row.name || ' ' || variant_row.name, 'color', unit_row.color,
            'yard_location', unit_row.yard_location, 'car_status', unit_row.status,
            'stock_class', unit_row.stock_class,
            'home_branch', case when unit_row.branch_id <> count_row.branch_id
                                then (select name from public.branches where id = unit_row.branch_id) end)
            order by line_row.result nulls first, model_row.name, line_row.vin)
          from public.stock_count_lines line_row
          left join public.stock_units unit_row on unit_row.id = line_row.stock_unit_id
          left join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
          left join public.vehicle_models model_row on model_row.id = variant_row.model_id
          where line_row.count_id = count_row.id), '[]'::jsonb)
      ) end,
    'history', coalesce((
      select jsonb_agg(jsonb_build_object('id', past.id, 'branch_name', branch_row.name, 'status', past.status,
          'started_at', past.started_at, 'closed_at', past.closed_at,
          'missing', (select count(*) from public.stock_count_lines where count_id = past.id and result = 'MISSING'),
          'extra', (select count(*) from public.stock_count_lines where count_id = past.id and result = 'EXTRA'),
          'expected', (select count(*) from public.stock_count_lines where count_id = past.id and expected))
          order by past.started_at desc)
      from (select * from public.stock_counts where organization_id = organization
              and (target_branch_id is null or branch_id = target_branch_id)
              and app_private.can_access_branch(organization, branch_id)
            order by started_at desc limit 12) past
      join public.branches branch_row on branch_row.id = past.branch_id), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.start_stock_count(uuid, text) from public, anon;
grant execute on function public.start_stock_count(uuid, text) to authenticated;
revoke all on function public.mark_stock_count_line(uuid, text, text, text) from public, anon;
grant execute on function public.mark_stock_count_line(uuid, text, text, text) to authenticated;
revoke all on function public.close_stock_count(uuid, bigint) from public, anon;
grant execute on function public.close_stock_count(uuid, bigint) to authenticated;
revoke all on function public.get_stock_count(uuid, uuid) from public, anon;
grant execute on function public.get_stock_count(uuid, uuid) to authenticated;
