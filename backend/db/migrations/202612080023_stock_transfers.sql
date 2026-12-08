-- Stock transfer between branches with acceptance (AGENTS.md §54.7 §15).
--
--   Request a car:  the receiving branch asks for a free car another branch holds → REQUESTED
--   Send a car:     the holding branch sends it straight away                     → DISPATCHED
--   Dispatch:       the holding branch sends a requested car (transporter, ETA)   → DISPATCHED
--   Accept:         the receiving branch takes it in; the car moves branch        → RECEIVED
--   Reject:         the receiving branch refuses it (reason); it goes back        → REJECTED
--   Cancel:         before dispatch, by the requester or the inventory lead       → CANCELLED
--
-- A dispatched car is IN_TRANSIT and cannot be allocated. One open transfer per car.
-- Acting on a transfer needs inventory.move plus access to the branch whose step it is.

create table if not exists public.stock_transfers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  transfer_number text not null,
  stock_unit_id uuid not null references public.stock_units(id),
  from_branch_id uuid not null references public.branches(id),
  to_branch_id uuid not null references public.branches(id),
  status text not null default 'REQUESTED'
    check (status in ('REQUESTED', 'DISPATCHED', 'RECEIVED', 'REJECTED', 'CANCELLED')),
  origin text not null check (origin in ('REQUEST', 'SEND')),
  reason text not null check (char_length(btrim(reason)) between 5 and 1000),
  needed_by date,
  transporter text check (transporter is null or char_length(transporter) <= 120),
  eta date,
  previous_unit_status text,
  requested_by uuid not null references public.profiles(id),
  requested_at timestamptz not null default now(),
  dispatched_by uuid references public.profiles(id),
  dispatched_at timestamptz,
  received_by uuid references public.profiles(id),
  received_at timestamptz,
  closed_reason text check (closed_reason is null or char_length(closed_reason) <= 1000),
  version integer not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint stock_transfers_branches_differ check (from_branch_id <> to_branch_id),
  constraint stock_transfers_number_unique unique (organization_id, transfer_number)
);
create unique index if not exists stock_transfers_open_unit_idx on public.stock_transfers (stock_unit_id)
  where status in ('REQUESTED', 'DISPATCHED');
create index if not exists stock_transfers_from_idx on public.stock_transfers (organization_id, from_branch_id, status, requested_at desc);
create index if not exists stock_transfers_to_idx on public.stock_transfers (organization_id, to_branch_id, status, requested_at desc);

alter table public.stock_transfers enable row level security;
revoke all on table public.stock_transfers from anon, authenticated;
grant select on table public.stock_transfers to authenticated;
drop policy if exists stock_transfers_read on public.stock_transfers;
create policy stock_transfers_read on public.stock_transfers for select to authenticated
using (
  organization_id = app_private.current_tenant_organization()
  and app_private.has_permission(organization_id, 'inventory.view')
  and (app_private.can_access_branch(organization_id, from_branch_id)
       or app_private.can_access_branch(organization_id, to_branch_id))
);

create or replace function app_private.lock_stock_transfer(target_transfer_id uuid, expected_version integer, organization uuid)
returns public.stock_transfers
language plpgsql
security definer
set search_path = ''
as $$
declare
  transfer_row public.stock_transfers%rowtype;
begin
  select * into transfer_row from public.stock_transfers
  where id = target_transfer_id and organization_id = organization for update;
  if not found or not (app_private.can_access_branch(organization, transfer_row.from_branch_id)
                       or app_private.can_access_branch(organization, transfer_row.to_branch_id)) then
    raise exception using errcode = 'P0002', message = 'STOCK_TRANSFER_NOT_FOUND';
  end if;
  if transfer_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'STOCK_TRANSFER_VERSION_CONFLICT';
  end if;
  return transfer_row;
end;
$$;

create or replace function app_private.next_transfer_number(organization uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  prefix text := 'TR-' || to_char(now() at time zone 'Asia/Kolkata', 'YYMM') || '-';
  last_number integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(organization::text || ':transfer-number', 0));
  select coalesce(max(substring(transfer_number from '\d+$')::integer), 0) into last_number
  from public.stock_transfers where organization_id = organization and transfer_number like prefix || '%';
  return prefix || lpad((last_number + 1)::text, 4, '0');
end;
$$;

-- Create a transfer: REQUEST (receiving branch asks) or SEND (holding branch sends now).
create or replace function public.create_stock_transfer(
  target_stock_unit_id uuid,
  target_to_branch_id uuid,
  target_origin text,
  target_reason text,
  target_needed_by date default null,
  target_transporter text default null,
  target_eta date default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.move');
  origin_key text := upper(coalesce(target_origin, ''));
  unit_row public.stock_units%rowtype;
  transfer_row public.stock_transfers%rowtype;
begin
  if origin_key not in ('REQUEST', 'SEND') then
    raise exception using errcode = '22023', message = 'TRANSFER_ORIGIN_INVALID';
  end if;
  if char_length(btrim(coalesce(target_reason, ''))) < 5 then
    raise exception using errcode = '22023', message = 'TRANSFER_REASON_REQUIRED';
  end if;
  select * into unit_row from public.stock_units
  where id = target_stock_unit_id and organization_id = organization and deleted_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'STOCK_UNIT_NOT_FOUND';
  end if;
  if unit_row.stock_class <> 'SALE' or unit_row.status not in ('AVAILABLE', 'HOLD') then
    raise exception using errcode = '22023', message = 'TRANSFER_CAR_NOT_FREE';
  end if;
  if unit_row.branch_id = target_to_branch_id then
    raise exception using errcode = '22023', message = 'TRANSFER_SAME_BRANCH';
  end if;
  if not exists (select 1 from public.branches where id = target_to_branch_id and organization_id = organization and deleted_at is null) then
    raise exception using errcode = '22023', message = 'TRANSFER_BRANCH_INVALID';
  end if;
  -- Requesting needs the receiving branch; sending needs the holding branch.
  if (origin_key = 'REQUEST' and not app_private.can_access_branch(organization, target_to_branch_id))
     or (origin_key = 'SEND' and not app_private.can_access_branch(organization, unit_row.branch_id)) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  if exists (select 1 from public.stock_transfers where stock_unit_id = unit_row.id and status in ('REQUESTED', 'DISPATCHED')) then
    raise exception using errcode = '23505', message = 'TRANSFER_ALREADY_OPEN';
  end if;
  insert into public.stock_transfers (organization_id, transfer_number, stock_unit_id, from_branch_id,
    to_branch_id, status, origin, reason, needed_by, transporter, eta, previous_unit_status,
    requested_by, dispatched_by, dispatched_at)
  values (organization, app_private.next_transfer_number(organization), unit_row.id, unit_row.branch_id,
    target_to_branch_id, case when origin_key = 'SEND' then 'DISPATCHED' else 'REQUESTED' end, origin_key,
    btrim(target_reason), target_needed_by, nullif(btrim(coalesce(target_transporter, '')), ''), target_eta,
    unit_row.status, auth.uid(),
    case when origin_key = 'SEND' then auth.uid() end, case when origin_key = 'SEND' then now() end)
  returning * into transfer_row;
  if origin_key = 'SEND' then
    update public.stock_units set status = 'IN_TRANSIT', version = version + 1, updated_at = now()
    where id = unit_row.id;
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(),
    case when origin_key = 'SEND' then 'stock_transfer.sent' else 'stock_transfer.requested' end,
    'stock_transfer', transfer_row.id::text, transfer_row.to_branch_id,
    jsonb_build_object('transfer_number', transfer_row.transfer_number, 'vin', unit_row.vin,
      'from_branch_id', transfer_row.from_branch_id, 'to_branch_id', transfer_row.to_branch_id));
  return jsonb_build_object('id', transfer_row.id, 'transfer_number', transfer_row.transfer_number,
    'status', transfer_row.status);
end;
$$;

-- DISPATCH (holding branch) · RECEIVE / REJECT (receiving branch) · CANCEL (requester or lead,
-- before dispatch) · RESCHEDULE (new ETA, either side, while dispatched).
create or replace function public.update_stock_transfer(
  target_transfer_id uuid,
  expected_version integer,
  target_action text,
  target_reason text default null,
  target_transporter text default null,
  target_eta date default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.move');
  action_key text := upper(coalesce(target_action, ''));
  transfer_row public.stock_transfers%rowtype;
  unit_row public.stock_units%rowtype;
  lead boolean;
begin
  transfer_row := app_private.lock_stock_transfer(target_transfer_id, expected_version, organization);
  lead := app_private.is_inventory_lead(organization);
  select * into unit_row from public.stock_units where id = transfer_row.stock_unit_id for update;

  if action_key = 'DISPATCH' then
    if transfer_row.status <> 'REQUESTED' then
      raise exception using errcode = '22023', message = 'TRANSFER_NOT_REQUESTED';
    end if;
    if not app_private.can_access_branch(organization, transfer_row.from_branch_id) then
      raise exception using errcode = '42501', message = 'TRANSFER_SENDING_BRANCH_ONLY';
    end if;
    if unit_row.status not in ('AVAILABLE', 'HOLD') or unit_row.branch_id <> transfer_row.from_branch_id then
      raise exception using errcode = '22023', message = 'TRANSFER_CAR_NOT_FREE';
    end if;
    update public.stock_units set status = 'IN_TRANSIT', version = version + 1, updated_at = now()
    where id = unit_row.id;
    update public.stock_transfers set status = 'DISPATCHED', dispatched_by = auth.uid(), dispatched_at = now(),
      previous_unit_status = unit_row.status,
      transporter = coalesce(nullif(btrim(coalesce(target_transporter, '')), ''), transporter),
      eta = coalesce(target_eta, eta), version = version + 1, updated_at = now()
    where id = transfer_row.id returning * into transfer_row;

  elsif action_key = 'RECEIVE' then
    if transfer_row.status <> 'DISPATCHED' then
      raise exception using errcode = '22023', message = 'TRANSFER_NOT_DISPATCHED';
    end if;
    if not app_private.can_access_branch(organization, transfer_row.to_branch_id) then
      raise exception using errcode = '42501', message = 'TRANSFER_RECEIVING_BRANCH_ONLY';
    end if;
    update public.stock_units set branch_id = transfer_row.to_branch_id, status = 'AVAILABLE',
      version = version + 1, updated_at = now()
    where id = unit_row.id;
    insert into public.stock_movements (organization_id, stock_unit_id, from_branch_id, to_branch_id,
      movement_type, reason, moved_by, moved_at)
    values (organization, unit_row.id, transfer_row.from_branch_id, transfer_row.to_branch_id,
      'BRANCH_TRANSFER', transfer_row.transfer_number || ': ' || transfer_row.reason, auth.uid(), now());
    update public.stock_transfers set status = 'RECEIVED', received_by = auth.uid(), received_at = now(),
      version = version + 1, updated_at = now()
    where id = transfer_row.id returning * into transfer_row;

  elsif action_key = 'REJECT' then
    if transfer_row.status <> 'DISPATCHED' then
      raise exception using errcode = '22023', message = 'TRANSFER_NOT_DISPATCHED';
    end if;
    if not app_private.can_access_branch(organization, transfer_row.to_branch_id) then
      raise exception using errcode = '42501', message = 'TRANSFER_RECEIVING_BRANCH_ONLY';
    end if;
    if char_length(btrim(coalesce(target_reason, ''))) < 5 then
      raise exception using errcode = '22023', message = 'TRANSFER_REASON_REQUIRED';
    end if;
    update public.stock_units set status = coalesce(transfer_row.previous_unit_status, 'AVAILABLE'),
      version = version + 1, updated_at = now()
    where id = unit_row.id;
    update public.stock_transfers set status = 'REJECTED', received_by = auth.uid(), received_at = now(),
      closed_reason = btrim(target_reason), version = version + 1, updated_at = now()
    where id = transfer_row.id returning * into transfer_row;

  elsif action_key = 'CANCEL' then
    if transfer_row.status <> 'REQUESTED' then
      raise exception using errcode = '22023', message = 'TRANSFER_NOT_REQUESTED';
    end if;
    if transfer_row.requested_by <> auth.uid() and not lead then
      raise exception using errcode = '42501', message = 'TRANSFER_CANCEL_NOT_ALLOWED';
    end if;
    if char_length(btrim(coalesce(target_reason, ''))) < 5 then
      raise exception using errcode = '22023', message = 'TRANSFER_REASON_REQUIRED';
    end if;
    update public.stock_transfers set status = 'CANCELLED', closed_reason = btrim(target_reason),
      version = version + 1, updated_at = now()
    where id = transfer_row.id returning * into transfer_row;

  elsif action_key = 'RESCHEDULE' then
    if transfer_row.status <> 'DISPATCHED' or target_eta is null then
      raise exception using errcode = '22023', message = 'TRANSFER_ETA_REQUIRED';
    end if;
    update public.stock_transfers set eta = target_eta, version = version + 1, updated_at = now()
    where id = transfer_row.id returning * into transfer_row;
  else
    raise exception using errcode = '22023', message = 'TRANSFER_ACTION_INVALID';
  end if;

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'stock_transfer.' || lower(action_key), 'stock_transfer',
    transfer_row.id::text, transfer_row.to_branch_id,
    jsonb_build_object('transfer_number', transfer_row.transfer_number, 'vin', unit_row.vin,
      'reason', nullif(btrim(coalesce(target_reason, '')), '')));
  return jsonb_build_object('id', transfer_row.id, 'status', transfer_row.status, 'version', transfer_row.version);
end;
$$;

-- Free sales cars in other branches the caller could request (no customer data).
create or replace function public.get_transfer_request_candidates(
  target_to_branch_id uuid, target_search text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.move');
  search_text text := nullif(btrim(coalesce(target_search, '')), '');
begin
  if not app_private.can_access_branch(organization, target_to_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  return coalesce((
    select jsonb_agg(item order by item ->> 'vehicle', item ->> 'branch_name')
    from (
      select jsonb_build_object(
        'stock_unit_id', unit_row.id, 'vin', unit_row.vin, 'color', unit_row.color,
        'vehicle', model_row.name || ' ' || variant_row.name,
        'branch_id', branch_row.id, 'branch_name', branch_row.name,
        'days_in_stock', (current_date - coalesce(unit_row.received_at::date, unit_row.created_at::date)),
        'status', unit_row.status) as item
      from public.stock_units unit_row
      join public.branches branch_row on branch_row.id = unit_row.branch_id and branch_row.deleted_at is null
      join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
      join public.vehicle_models model_row on model_row.id = variant_row.model_id
      where unit_row.organization_id = organization and unit_row.deleted_at is null
        and unit_row.stock_class = 'SALE' and unit_row.status = 'AVAILABLE'
        and unit_row.branch_id <> target_to_branch_id
        and not exists (select 1 from public.stock_transfers open_row
                        where open_row.stock_unit_id = unit_row.id and open_row.status in ('REQUESTED', 'DISPATCHED'))
        and (search_text is null or model_row.name || ' ' || variant_row.name ilike '%' || search_text || '%'
             or unit_row.vin ilike '%' || search_text || '%' or coalesce(unit_row.color, '') ilike '%' || search_text || '%')
      order by model_row.name, variant_row.name
      limit 50) candidates), '[]'::jsonb);
end;
$$;

create or replace function public.get_stock_transfer_page(
  target_view text default 'OPEN',
  target_branch_id uuid default null,
  target_search text default null,
  page_number integer default 1,
  page_size integer default 25,
  target_from date default null,
  target_to date default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.view');
  view_key text := upper(coalesce(target_view, 'OPEN'));
  search_text text := nullif(btrim(coalesce(target_search, '')), '');
  result jsonb;
begin
  if view_key not in ('OPEN', 'TO_SEND', 'TO_RECEIVE', 'IN_TRANSIT', 'MY_REQUESTS', 'CLOSED', 'ALL') then
    raise exception using errcode = '22023', message = 'INVALID_TRANSFER_VIEW';
  end if;
  if page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_PAGINATION';
  end if;
  with accessible as materialized (
    select branch_row.id from public.branches branch_row
    where branch_row.organization_id = organization and branch_row.deleted_at is null
      and app_private.can_access_branch(organization, branch_row.id)
  ), scoped as materialized (
    select transfer_row.*,
      transfer_row.from_branch_id in (select id from accessible) as can_send,
      transfer_row.to_branch_id in (select id from accessible) as can_receive,
      (transfer_row.status = 'DISPATCHED' and transfer_row.eta < current_date) as is_late
    from public.stock_transfers transfer_row
    where transfer_row.organization_id = organization
      and (transfer_row.from_branch_id in (select id from accessible) or transfer_row.to_branch_id in (select id from accessible))
      and (target_branch_id is null or transfer_row.from_branch_id = target_branch_id or transfer_row.to_branch_id = target_branch_id)
  ), filtered as materialized (
    select scoped.*, unit_row.vin, unit_row.color, model_row.name || ' ' || variant_row.name as vehicle,
      from_row.name as from_branch_name, to_row.name as to_branch_name,
      requester.full_name as requested_by_name, dispatcher.full_name as dispatched_by_name,
      receiver.full_name as received_by_name
    from scoped
    join public.stock_units unit_row on unit_row.id = scoped.stock_unit_id
    join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
    join public.vehicle_models model_row on model_row.id = variant_row.model_id
    join public.branches from_row on from_row.id = scoped.from_branch_id
    join public.branches to_row on to_row.id = scoped.to_branch_id
    left join public.profiles requester on requester.id = scoped.requested_by
    left join public.profiles dispatcher on dispatcher.id = scoped.dispatched_by
    left join public.profiles receiver on receiver.id = scoped.received_by
    where (case view_key
            when 'OPEN' then scoped.status in ('REQUESTED', 'DISPATCHED')
            when 'TO_SEND' then scoped.status = 'REQUESTED' and scoped.can_send
            when 'TO_RECEIVE' then scoped.status = 'DISPATCHED' and scoped.can_receive
            when 'IN_TRANSIT' then scoped.status = 'DISPATCHED'
            when 'MY_REQUESTS' then scoped.requested_by = auth.uid()
            when 'CLOSED' then scoped.status in ('RECEIVED', 'REJECTED', 'CANCELLED')
            else true end)
      and (search_text is null or scoped.transfer_number ilike '%' || search_text || '%'
           or unit_row.vin ilike '%' || search_text || '%'
           or model_row.name || ' ' || variant_row.name ilike '%' || search_text || '%')
      and (target_from is null or (scoped.requested_at at time zone 'Asia/Kolkata')::date >= target_from)
      and (target_to is null or (scoped.requested_at at time zone 'Asia/Kolkata')::date <= target_to)
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'can_move', app_private.has_permission(organization, 'inventory.move'),
    'is_lead', app_private.is_inventory_lead(organization),
    'viewer_id', auth.uid(),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name) order by branch_row.name)
      from public.branches branch_row where branch_row.organization_id = organization and branch_row.deleted_at is null), '[]'::jsonb),
    'counts', jsonb_build_object(
      'OPEN', (select count(*) from scoped where status in ('REQUESTED', 'DISPATCHED')),
      'TO_SEND', (select count(*) from scoped where status = 'REQUESTED' and can_send),
      'TO_RECEIVE', (select count(*) from scoped where status = 'DISPATCHED' and can_receive),
      'IN_TRANSIT', (select count(*) from scoped where status = 'DISPATCHED'),
      'MY_REQUESTS', (select count(*) from scoped where requested_by = auth.uid()),
      'CLOSED', (select count(*) from scoped where status in ('RECEIVED', 'REJECTED', 'CANCELLED')),
      'ALL', (select count(*) from scoped)),
    'kpis', jsonb_build_object(
      'late', (select count(*) from scoped where is_late),
      'received_30d', (select count(*) from scoped where status = 'RECEIVED' and received_at >= now() - interval '30 days'),
      'rejected_30d', (select count(*) from scoped where status = 'REJECTED' and received_at >= now() - interval '30 days'),
      'avg_transit_days', (select round(avg(extract(epoch from received_at - dispatched_at) / 86400)::numeric, 1)
                           from scoped where status = 'RECEIVED' and received_at >= now() - interval '90 days')),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', page_row.id, 'transfer_number', page_row.transfer_number, 'version', page_row.version,
        'status', page_row.status, 'origin', page_row.origin, 'reason', page_row.reason,
        'stock_unit_id', page_row.stock_unit_id, 'vin', page_row.vin, 'vehicle', page_row.vehicle,
        'color', page_row.color, 'from_branch_name', page_row.from_branch_name,
        'to_branch_name', page_row.to_branch_name, 'needed_by', page_row.needed_by,
        'transporter', page_row.transporter, 'eta', page_row.eta, 'is_late', page_row.is_late,
        'requested_at', page_row.requested_at, 'requested_by', page_row.requested_by,
        'requested_by_name', page_row.requested_by_name, 'dispatched_at', page_row.dispatched_at,
        'dispatched_by_name', page_row.dispatched_by_name, 'received_at', page_row.received_at,
        'received_by_name', page_row.received_by_name, 'closed_reason', page_row.closed_reason,
        'can_send', page_row.can_send, 'can_receive', page_row.can_receive)
        order by page_row.requested_at desc, page_row.id)
      from (select * from filtered order by requested_at desc, id
            limit page_size offset (page_number - 1) * page_size) page_row), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

revoke all on function public.create_stock_transfer(uuid, uuid, text, text, date, text, date) from public, anon;
revoke all on function public.update_stock_transfer(uuid, integer, text, text, text, date) from public, anon;
revoke all on function public.get_transfer_request_candidates(uuid, text) from public, anon;
revoke all on function public.get_stock_transfer_page(text, uuid, text, integer, integer, date, date) from public, anon;
grant execute on function public.create_stock_transfer(uuid, uuid, text, text, date, text, date) to authenticated;
grant execute on function public.update_stock_transfer(uuid, integer, text, text, text, date) to authenticated;
grant execute on function public.get_transfer_request_candidates(uuid, text) to authenticated;
grant execute on function public.get_stock_transfer_page(text, uuid, text, integer, integer, date, date) to authenticated;
