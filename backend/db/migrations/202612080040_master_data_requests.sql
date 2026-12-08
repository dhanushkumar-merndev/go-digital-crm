-- Request-and-approve for missing master data (owner decision 2026-12-08). Someone who cannot
-- add a colour, model, variant or accessory asks for it from the form they are filling;
-- whoever may add it approves (the item is created at once, and filled into the record that
-- asked when there is one) or rejects with a reason.
--   COLOUR / MODEL / VARIANT  decided by holders of integration.manage (Client Admin, System
--                             Administrator: the people who keep master data today)
--   ACCESSORY                 decided by holders of accessories.manage
-- Approvers get a notification when a request arrives; the requester gets one with the result.
-- Writes only through the RPCs below; every decision is audited.

create table if not exists public.master_data_requests (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid references public.branches(id),
  kind text not null check (kind in ('COLOUR', 'MODEL', 'VARIANT', 'ACCESSORY')),
  requested jsonb not null,
  note text check (note is null or char_length(note) <= 500),
  status text not null default 'PENDING' check (status in ('PENDING', 'APPROVED', 'REJECTED')),
  requested_by uuid not null references public.profiles(id),
  decided_by uuid references public.profiles(id),
  decided_at timestamptz,
  decision_reason text check (decision_reason is null or char_length(decision_reason) <= 500),
  created_item_id uuid,
  source_type text check (source_type is null or source_type in ('STOCK_UNIT', 'STOCK_ORDER', 'IMPORT', 'INTAKE', 'OTHER')),
  source_id uuid,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists master_data_requests_org_status_idx
  on public.master_data_requests (organization_id, status, created_at desc);
create unique index if not exists master_data_requests_one_open
  on public.master_data_requests (organization_id, kind, lower(requested ->> 'name'),
    coalesce(requested ->> 'model_id', ''), coalesce(requested ->> 'brand_id', ''))
  where status = 'PENDING';
alter table public.master_data_requests enable row level security;
drop policy if exists master_data_requests_read on public.master_data_requests;
create policy master_data_requests_read on public.master_data_requests for select to authenticated
  using (organization_id = app_private.current_tenant_organization()
         and (requested_by = auth.uid()
              or app_private.has_permission(organization_id, 'integration.manage')
              or (kind = 'ACCESSORY' and app_private.has_permission(organization_id, 'accessories.manage'))));
revoke insert, update, delete on public.master_data_requests from authenticated, anon;
grant select on public.master_data_requests to authenticated;

create or replace function app_private.can_decide_master_data(target_organization uuid, target_kind text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case when target_kind = 'ACCESSORY'
    then app_private.has_permission(target_organization, 'accessories.manage')
      or app_private.has_permission(target_organization, 'integration.manage')
    else app_private.has_permission(target_organization, 'integration.manage') end;
$$;

create or replace function public.request_master_data(
  target_kind text,
  target_values jsonb,
  target_note text default null,
  target_source_type text default null,
  target_source_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  kind_key text := upper(btrim(coalesce(target_kind, '')));
  item_name text := btrim(coalesce(target_values ->> 'name', ''));
  model uuid;
  brand uuid;
  existing public.master_data_requests%rowtype;
  request_row public.master_data_requests%rowtype;
  values_clean jsonb;
begin
  if auth.uid() is null or organization is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if not (app_private.has_permission(organization, 'inventory.view')
          or app_private.has_permission(organization, 'accessories.view')
          or app_private.has_permission(organization, 'integration.manage')) then
    raise exception using errcode = '42501', message = 'MASTER_DATA_REQUEST_NOT_ALLOWED';
  end if;
  if kind_key not in ('COLOUR', 'MODEL', 'VARIANT', 'ACCESSORY') then
    raise exception using errcode = '22023', message = 'MASTER_DATA_KIND_INVALID';
  end if;
  if char_length(item_name) not between 2 and 80 then
    raise exception using errcode = '22023', message = 'MASTER_DATA_NAME_INVALID';
  end if;
  values_clean := jsonb_build_object('name', item_name);

  if kind_key = 'COLOUR' then
    if exists (select 1 from public.vehicle_colours where organization_id = organization
               and lower(name) = lower(item_name) and active) then
      raise exception using errcode = '23505', message = 'MASTER_DATA_ALREADY_EXISTS';
    end if;
  elsif kind_key = 'MODEL' then
    brand := nullif(target_values ->> 'brand_id', '')::uuid;
    if not exists (select 1 from public.vehicle_brands where id = brand and organization_id = organization) then
      raise exception using errcode = '22023', message = 'MASTER_DATA_BRAND_REQUIRED';
    end if;
    if exists (select 1 from public.vehicle_models where organization_id = organization and brand_id = brand
               and lower(name) = lower(item_name) and active) then
      raise exception using errcode = '23505', message = 'MASTER_DATA_ALREADY_EXISTS';
    end if;
    values_clean := values_clean || jsonb_build_object('brand_id', brand);
  elsif kind_key = 'VARIANT' then
    model := nullif(target_values ->> 'model_id', '')::uuid;
    if not exists (select 1 from public.vehicle_models where id = model and organization_id = organization) then
      raise exception using errcode = '22023', message = 'MASTER_DATA_MODEL_REQUIRED';
    end if;
    if exists (select 1 from public.vehicle_variants where organization_id = organization and model_id = model
               and lower(name) = lower(item_name) and active) then
      raise exception using errcode = '23505', message = 'MASTER_DATA_ALREADY_EXISTS';
    end if;
    values_clean := values_clean || jsonb_build_object('model_id', model);
  else
    if char_length(btrim(coalesce(target_values ->> 'part_number', ''))) not between 2 and 60
       or coalesce(target_values ->> 'category', '') not in ('EXTERIOR', 'INTERIOR', 'ELECTRICAL', 'CAR_CARE', 'SAFETY_UTILITY')
       or coalesce(nullif(target_values ->> 'price', '')::numeric, -1) < 0 then
      raise exception using errcode = '22023', message = 'MASTER_DATA_ACCESSORY_DETAILS_REQUIRED';
    end if;
    if exists (select 1 from public.accessories where organization_id = organization
               and (lower(name) = lower(item_name) or lower(part_number) = lower(btrim(target_values ->> 'part_number')))) then
      raise exception using errcode = '23505', message = 'MASTER_DATA_ALREADY_EXISTS';
    end if;
    values_clean := values_clean || jsonb_build_object('part_number', btrim(target_values ->> 'part_number'),
      'category', target_values ->> 'category', 'price', (target_values ->> 'price')::numeric);
  end if;

  select * into existing from public.master_data_requests
  where organization_id = organization and kind = kind_key and status = 'PENDING'
    and lower(requested ->> 'name') = lower(item_name)
    and coalesce(requested ->> 'model_id', '') = coalesce(values_clean ->> 'model_id', '')
    and coalesce(requested ->> 'brand_id', '') = coalesce(values_clean ->> 'brand_id', '');
  if found then
    return jsonb_build_object('id', existing.id, 'status', existing.status, 'already_requested', true);
  end if;

  insert into public.master_data_requests (organization_id, kind, requested, note, requested_by, source_type, source_id)
  values (organization, kind_key, values_clean, nullif(btrim(coalesce(target_note, '')), ''), auth.uid(),
          target_source_type, target_source_id)
  returning * into request_row;

  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
  select organization, profile_row.id, 'master_data.requested',
    'New ' || lower(kind_key) || ' requested: ' || item_name,
    coalesce((select full_name from public.profiles where id = auth.uid()), 'Someone') || ' asked for it. Approve or reject it under Requests in CRM Configuration or Master Data.',
    'master_data_request', request_row.id, 'master_data_request:' || request_row.id || ':' || profile_row.id
  from public.profiles profile_row
  where profile_row.organization_id = organization and profile_row.active and profile_row.deleted_at is null
    and profile_row.id <> auth.uid()
    and exists (select 1 from public.user_role_assignments assignment_row
                join public.role_permissions rp on rp.role_id = assignment_row.role_id
                join public.permissions permission_row on permission_row.id = rp.permission_id
                where assignment_row.user_id = profile_row.id and assignment_row.active
                  and permission_row.permission_key = case when kind_key = 'ACCESSORY'
                    then 'accessories.manage' else 'integration.manage' end);

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'master_data.requested', 'master_data_request', request_row.id::text,
          jsonb_build_object('kind', kind_key, 'requested', values_clean));
  return jsonb_build_object('id', request_row.id, 'status', request_row.status, 'already_requested', false);
end;
$$;

create or replace function public.get_master_data_request_page(
  target_status text default 'PENDING',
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
  organization uuid := app_private.current_tenant_organization();
  status_key text := upper(coalesce(target_status, 'PENDING'));
  can_manage boolean;
  can_accessories boolean;
begin
  if auth.uid() is null or organization is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if status_key not in ('ALL', 'PENDING', 'APPROVED', 'REJECTED') then
    raise exception using errcode = '22023', message = 'INVALID_STATUS_FILTER';
  end if;
  if page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_PAGINATION';
  end if;
  can_manage := app_private.has_permission(organization, 'integration.manage');
  can_accessories := can_manage or app_private.has_permission(organization, 'accessories.manage');
  return (
    with visible as materialized (
      select request_row.*, requester.full_name as requested_by_name, decider.full_name as decided_by_name,
        (can_manage or (request_row.kind = 'ACCESSORY' and can_accessories)) as can_decide
      from public.master_data_requests request_row
      join public.profiles requester on requester.id = request_row.requested_by
      left join public.profiles decider on decider.id = request_row.decided_by
      where request_row.organization_id = organization
        and (request_row.requested_by = auth.uid() or can_manage
             or (request_row.kind = 'ACCESSORY' and can_accessories))
    ), filtered as (
      select * from visible where status_key = 'ALL' or status = status_key
    )
    select jsonb_build_object(
      'total', (select count(*) from filtered),
      'counts', jsonb_build_object(
        'PENDING', (select count(*) from visible where status = 'PENDING'),
        'APPROVED', (select count(*) from visible where status = 'APPROVED'),
        'REJECTED', (select count(*) from visible where status = 'REJECTED'),
        'ALL', (select count(*) from visible)),
      'can_decide_any', can_accessories,
      'rows', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', page_row.id, 'kind', page_row.kind, 'status', page_row.status, 'version', page_row.version,
          'name', page_row.requested ->> 'name',
          'brand_name', (select name from public.vehicle_brands where id::text = page_row.requested ->> 'brand_id'),
          'model_name', (select name from public.vehicle_models where id::text = page_row.requested ->> 'model_id'),
          'part_number', page_row.requested ->> 'part_number', 'category', page_row.requested ->> 'category',
          'price', page_row.requested ->> 'price', 'note', page_row.note,
          'requested_by_name', page_row.requested_by_name, 'created_at', page_row.created_at,
          'decided_by_name', page_row.decided_by_name, 'decided_at', page_row.decided_at,
          'decision_reason', page_row.decision_reason, 'can_decide', page_row.can_decide,
          'mine', page_row.requested_by = auth.uid())
          order by page_row.created_at desc, page_row.id)
        from (select * from filtered order by created_at desc, id
              limit page_size offset (page_number - 1) * page_size) page_row), '[]'::jsonb)
    )
  );
end;
$$;

create or replace function public.decide_master_data_request(
  target_request_id uuid,
  expected_version bigint,
  target_decision text,
  target_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  decision text := upper(btrim(coalesce(target_decision, '')));
  request_row public.master_data_requests%rowtype;
  item uuid;
  item_name text;
begin
  if auth.uid() is null or organization is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if decision not in ('APPROVE', 'REJECT') then
    raise exception using errcode = '22023', message = 'MASTER_DATA_DECISION_INVALID';
  end if;
  select * into request_row from public.master_data_requests
  where id = target_request_id and organization_id = organization for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'MASTER_DATA_REQUEST_NOT_FOUND';
  end if;
  if not app_private.can_decide_master_data(organization, request_row.kind) then
    raise exception using errcode = '42501', message = 'MASTER_DATA_DECIDE_NOT_ALLOWED';
  end if;
  if request_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'MASTER_DATA_REQUEST_VERSION_CONFLICT';
  end if;
  if request_row.status <> 'PENDING' then
    raise exception using errcode = '22023', message = 'MASTER_DATA_REQUEST_CLOSED';
  end if;
  if decision = 'REJECT' and char_length(btrim(coalesce(target_reason, ''))) < 5 then
    raise exception using errcode = '22023', message = 'MASTER_DATA_REASON_REQUIRED';
  end if;
  item_name := request_row.requested ->> 'name';

  if decision = 'APPROVE' then
    if request_row.kind = 'COLOUR' then
      insert into public.vehicle_colours (organization_id, name, active)
      values (organization, item_name, true)
      on conflict (organization_id, name) do update set active = true
      returning id into item;
      if request_row.source_type = 'STOCK_UNIT' and request_row.source_id is not null then
        update public.stock_units set color = item_name, version = version + 1, updated_at = now()
        where id = request_row.source_id and organization_id = organization
          and nullif(btrim(coalesce(color, '')), '') is null;
      end if;
    elsif request_row.kind = 'MODEL' then
      insert into public.vehicle_models (organization_id, brand_id, name, active)
      values (organization, (request_row.requested ->> 'brand_id')::uuid, item_name, true)
      on conflict (organization_id, brand_id, name) do update set active = true
      returning id into item;
    elsif request_row.kind = 'VARIANT' then
      insert into public.vehicle_variants (organization_id, model_id, name, specifications, active)
      values (organization, (request_row.requested ->> 'model_id')::uuid, item_name, '{}'::jsonb, true)
      on conflict (organization_id, model_id, name) do update set active = true
      returning id into item;
    else
      insert into public.accessories (organization_id, name, part_number, category, price, stock_quantity, oem, active)
      values (organization, item_name, request_row.requested ->> 'part_number', request_row.requested ->> 'category',
              (request_row.requested ->> 'price')::numeric, 0, true, true)
      returning id into item;
    end if;
  end if;

  update public.master_data_requests
  set status = case decision when 'APPROVE' then 'APPROVED' else 'REJECTED' end,
      decided_by = auth.uid(), decided_at = now(),
      decision_reason = nullif(btrim(coalesce(target_reason, '')), ''),
      created_item_id = item, version = version + 1, updated_at = now()
  where id = request_row.id
  returning * into request_row;

  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
  values (organization, request_row.requested_by, 'master_data.decided',
    case when decision = 'APPROVE' then initcap(lower(request_row.kind)) || ' added: ' || item_name
         else initcap(lower(request_row.kind)) || ' not added: ' || item_name end,
    case when decision = 'APPROVE' then 'It is ready to pick now.'
         else 'Reason: ' || request_row.decision_reason end,
    'master_data_request', request_row.id, 'master_data_decided:' || request_row.id);

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'master_data.request_decided', 'master_data_request', request_row.id::text,
          jsonb_build_object('kind', request_row.kind, 'name', item_name, 'decision', decision,
                             'reason', request_row.decision_reason, 'created_item_id', item));
  return jsonb_build_object('id', request_row.id, 'status', request_row.status, 'created_item_id', item);
end;
$$;

revoke all on function app_private.can_decide_master_data(uuid, text) from public, anon, authenticated;
revoke all on function public.request_master_data(text, jsonb, text, text, uuid) from public, anon;
grant execute on function public.request_master_data(text, jsonb, text, text, uuid) to authenticated;
revoke all on function public.get_master_data_request_page(text, integer, integer) from public, anon;
grant execute on function public.get_master_data_request_page(text, integer, integer) to authenticated;
revoke all on function public.decide_master_data_request(uuid, bigint, text, text) from public, anon;
grant execute on function public.decide_master_data_request(uuid, bigint, text, text) to authenticated;
