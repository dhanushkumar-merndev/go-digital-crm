-- Inventory requests flow (Step 2; AGENTS.md §54.7 §12): the queue, replace / cancel after
-- allocation, and lost or cancelled bookings.
--
-- * get_inventory_request_page / get_inventory_request_detail: the queue and one request's
--   timeline. claim / unclaim / reassign (manager) / fail / note.
-- * replace_stock_allocation: swap the booking's car in one step. The booking stays Allocated;
--   the old car goes back to stock (or on hold when it is damaged); both moves are logged.
-- * Cancelling a booking that holds a car records the cancellation and opens a RELEASE_CAR
--   request instead of refusing; when Inventory releases the car the booking is cancelled.
-- * A lead marked Lost cancels its bookings' pending requests (and the booking when it holds no
--   car); with a car it opens a RELEASE_CAR request the same way.
-- * A booking cancelled or delivered closes its open requests. Changing an allocated booking's
--   variant or colour so it no longer fits the car opens a REPLACE_CAR request.

alter table public.bookings
  add column if not exists cancel_requested_at timestamptz,
  add column if not exists cancel_requested_by uuid references public.profiles(id),
  add column if not exists cancel_reason text;

-- Inventory leads (manager-level) may reassign; executives work their own claims.
create or replace function app_private.is_inventory_lead(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id
    where assignment_row.user_id = auth.uid() and assignment_row.active
      and assignment_row.organization_id = target_organization_id
      and role_row.role_key in ('inventory_manager', 'client_admin', 'system_administrator')
  );
$$;
revoke all on function app_private.is_inventory_lead(uuid) from public, anon, authenticated;

create or replace function app_private.inventory_actor_org(target_permission text)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  select profile_row.organization_id into organization from public.profiles profile_row
  where profile_row.id = auth.uid() and profile_row.active and profile_row.deleted_at is null;
  if organization is null or not app_private.has_permission(organization, target_permission) then
    raise exception using errcode = '42501', message = 'INVENTORY_PERMISSION_REQUIRED';
  end if;
  return organization;
end;
$$;
revoke all on function app_private.inventory_actor_org(text) from public, anon, authenticated;

-- ------------------------------------------------------------------ booking status follows car
create or replace function app_private.sync_booking_status_from_allocation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  booking_record public.bookings%rowtype;
  unit_vin text;
  replacing boolean := coalesce(current_setting('app.inventory_replacing', true), '') = 'on';
begin
  if new.booking_id is null then
    return new;
  end if;
  select * into booking_record from public.bookings where id = new.booking_id for update;
  if not found then
    return new;
  end if;
  select vin into unit_vin from public.stock_units where id = new.stock_unit_id;

  if new.status = 'ALLOCATED'
     and (tg_op = 'INSERT' or old.status is distinct from 'ALLOCATED')
     and booking_record.status in ('CONFIRMED', 'AWAITING_ALLOCATION') then
    update public.bookings
    set status = 'ALLOCATED', version = version + 1, updated_at = now()
    where id = booking_record.id;
    insert into public.booking_status_history (organization_id, booking_id, from_status, to_status, changed_by, reason)
    values (booking_record.organization_id, booking_record.id, booking_record.status, 'ALLOCATED',
            coalesce(new.allocated_by, auth.uid()), 'Car allocated by Inventory: ' || coalesce(unit_vin, 'unit'));
  elsif tg_op = 'UPDATE' and not replacing
     and new.status = 'RELEASED' and old.status in ('RESERVED', 'ALLOCATED')
     and booking_record.status in ('CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED')
     and not exists (
       select 1 from public.stock_allocations other_row
       where other_row.booking_id = booking_record.id and other_row.id <> new.id
         and other_row.status in ('RESERVED', 'ALLOCATED', 'READY_FOR_DELIVERY')
     ) then
    if booking_record.cancel_requested_at is not null then
      -- The sales side asked to cancel; the car is back, so the booking is cancelled now.
      update public.bookings
      set status = 'CANCELLED', version = version + 1, updated_at = now()
      where id = booking_record.id;
      insert into public.booking_status_history (organization_id, booking_id, from_status, to_status, changed_by, reason)
      values (booking_record.organization_id, booking_record.id, booking_record.status, 'CANCELLED',
              coalesce(new.released_by, auth.uid()),
              'Car released by Inventory; booking cancelled as requested'
                || coalesce(': ' || nullif(btrim(booking_record.cancel_reason), ''), ''));
    elsif booking_record.status = 'ALLOCATED' then
      update public.bookings
      set status = 'AWAITING_ALLOCATION', version = version + 1, updated_at = now()
      where id = booking_record.id;
      insert into public.booking_status_history (organization_id, booking_id, from_status, to_status, changed_by, reason)
      values (booking_record.organization_id, booking_record.id, 'ALLOCATED', 'AWAITING_ALLOCATION',
              coalesce(new.released_by, auth.uid()),
              'Car released by Inventory' || coalesce(': ' || nullif(btrim(new.release_reason), ''), ''));
    end if;
  end if;
  return new;
end;
$$;

create or replace function app_private.sync_inventory_requests_from_allocation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  booking_record public.bookings%rowtype;
  replacing boolean := coalesce(current_setting('app.inventory_replacing', true), '') = 'on';
begin
  if new.booking_id is null then
    return new;
  end if;
  if new.status in ('RESERVED', 'ALLOCATED')
     and (tg_op = 'INSERT' or old.status is distinct from new.status) then
    perform app_private.close_inventory_requests(new.booking_id, null,
      array['BOOKING_CAR', 'REPLACE_CAR'], 'DONE', new.stock_unit_id,
      case when replacing then 'Car replaced' else 'Car allocated' end, coalesce(new.allocated_by, auth.uid()));
  elsif tg_op = 'UPDATE' and new.status = 'RELEASED' and old.status in ('RESERVED', 'ALLOCATED')
        and not replacing then
    select * into booking_record from public.bookings where id = new.booking_id;
    perform app_private.close_inventory_requests(new.booking_id, null, array['RELEASE_CAR', 'REPLACE_CAR'],
      'DONE', new.stock_unit_id, 'Car released', coalesce(new.released_by, auth.uid()));
    if found and booking_record.deleted_at is null and booking_record.cancel_requested_at is null
       and booking_record.status in ('CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED') then
      perform app_private.open_inventory_request(booking_record.organization_id, booking_record.branch_id,
        'BOOKING_CAR', booking_record.id, null, null, booking_record.expected_delivery_date::timestamptz,
        'Car released' || coalesce(': ' || nullif(btrim(new.release_reason), ''), ''),
        coalesce(new.released_by, auth.uid()));
    end if;
  end if;
  return new;
end;
$$;

-- ------------------------------------------------------------------ booking side triggers
create or replace function app_private.sync_inventory_requests_from_booking()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  held public.stock_allocations%rowtype;
  held_unit public.stock_units%rowtype;
begin
  if new.status in ('CANCELLED', 'DELIVERED') and old.status is distinct from new.status then
    perform app_private.close_inventory_requests(new.id, null, array['BOOKING_CAR', 'REPLACE_CAR'],
      'CANCELLED', null,
      case when new.status = 'CANCELLED' then 'Booking cancelled' else 'Booking delivered' end, auth.uid());
    return new;
  end if;
  if (new.variant_id is distinct from old.variant_id or new.color is distinct from old.color)
     and new.status in ('ALLOCATED', 'CONFIRMED', 'AWAITING_ALLOCATION') then
    select * into held from public.stock_allocations
    where booking_id = new.id and status in ('RESERVED', 'ALLOCATED') limit 1;
    if found then
      select * into held_unit from public.stock_units where id = held.stock_unit_id;
      if held_unit.variant_id is distinct from new.variant_id
         or (new.color is not null and lower(coalesce(held_unit.color, '')) <> lower(new.color)) then
        perform app_private.open_inventory_request(new.organization_id, new.branch_id, 'REPLACE_CAR',
          new.id, null, held.stock_unit_id, new.expected_delivery_date::timestamptz,
          'Customer changed the car: allocated ' || coalesce(held_unit.vin, 'car') || ' no longer fits', auth.uid());
      end if;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function app_private.sync_inventory_requests_from_booking() from public, anon, authenticated;
drop trigger if exists bookings_sync_inventory_requests on public.bookings;
create trigger bookings_sync_inventory_requests
  after update of status, variant_id, color on public.bookings
  for each row execute function app_private.sync_inventory_requests_from_booking();

-- A lead marked Lost: its open bookings stop needing a car.
create or replace function app_private.cancel_bookings_for_lost_lead()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  booking_record public.bookings%rowtype;
  held public.stock_allocations%rowtype;
  why text := 'Lead marked lost' || coalesce(': ' || nullif(btrim(new.lost_reason), ''), '');
begin
  if new.lifecycle_status <> 'Lost' or old.lifecycle_status = 'Lost' then
    return new;
  end if;
  for booking_record in
    select * from public.bookings
    where lead_id = new.id and deleted_at is null
      and status in ('CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED')
    for update
  loop
    select * into held from public.stock_allocations
    where booking_id = booking_record.id and status in ('RESERVED', 'ALLOCATED') limit 1;
    if found then
      update public.bookings
      set cancel_requested_at = now(), cancel_requested_by = auth.uid(), cancel_reason = why,
          version = version + 1, updated_at = now()
      where id = booking_record.id;
      perform app_private.close_inventory_requests(booking_record.id, null, array['BOOKING_CAR', 'REPLACE_CAR'],
        'CANCELLED', null, why, auth.uid());
      perform app_private.open_inventory_request(booking_record.organization_id, booking_record.branch_id,
        'RELEASE_CAR', booking_record.id, null, held.stock_unit_id, now(), why, auth.uid());
    else
      update public.bookings
      set status = 'CANCELLED', cancel_reason = why, version = version + 1, updated_at = now()
      where id = booking_record.id;
      insert into public.booking_status_history (organization_id, booking_id, from_status, to_status, changed_by, reason)
      values (booking_record.organization_id, booking_record.id, booking_record.status, 'CANCELLED', auth.uid(), why);
    end if;
  end loop;
  return new;
end;
$$;
revoke all on function app_private.cancel_bookings_for_lost_lead() from public, anon, authenticated;
drop trigger if exists leads_cancel_bookings_when_lost on public.leads;
create trigger leads_cancel_bookings_when_lost
  after update of lifecycle_status on public.leads
  for each row execute function app_private.cancel_bookings_for_lost_lead();

-- Cancelling a booking that still holds a car: record it and ask Inventory to release.
do $patch$
declare
  definition text := pg_get_functiondef('public.transition_booking_status(uuid, bigint, text, text, date, uuid)'::regprocedure);
  old_text text := $o$    raise exception using errcode = '23514', message = 'RELEASE_STOCK_BEFORE_CANCELLING';
  end if;$o$;
  new_text text := $n$    -- Not refused any more: the cancellation is recorded and Inventory gets a RELEASE_CAR
    -- request; releasing the car then cancels the booking (sync_booking_status_from_allocation).
    update public.bookings
    set cancel_requested_at = now(), cancel_requested_by = auth.uid(), cancel_reason = normalized_reason,
        version = version + 1, updated_at = now()
    where id = booking_row.id
    returning * into booking_row;
    perform app_private.open_inventory_request(booking_row.organization_id, booking_row.branch_id,
      'RELEASE_CAR', booking_row.id, null,
      (select allocation_row.stock_unit_id from public.stock_allocations allocation_row
       where allocation_row.booking_id = booking_row.id and allocation_row.status in ('RESERVED', 'ALLOCATED') limit 1),
      now(), 'Booking cancelled: ' || coalesce(nullif(normalized_reason, ''), 'no reason given'), auth.uid());
    perform app_private.close_inventory_requests(booking_row.id, null, array['BOOKING_CAR', 'REPLACE_CAR'],
      'CANCELLED', null, 'Booking cancellation requested', auth.uid());
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, request_id, metadata)
    values (current_organization_id, auth.uid(), 'booking.cancel_requested', 'booking', booking_row.id::text,
            booking_row.branch_id, target_request_id, jsonb_build_object('reason', normalized_reason));
    return jsonb_build_object('id', booking_row.id, 'version', booking_row.version, 'status', booking_row.status,
      'expected_delivery_date', booking_row.expected_delivery_date, 'cancel_pending', true, 'replayed', false);
  end if;$n$;
begin
  if position('cancel_pending' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'transition_booking_status anchor not found: cancel request not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ queue reads
create or replace function public.get_inventory_request_page(
  target_kind text default 'BOOKING_CAR',
  target_status text default 'OPEN',
  target_mine text default 'ALL',
  target_branch_id uuid default null,
  target_search text default null,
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
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  kinds text[];
  result jsonb;
begin
  if target_kind not in ('BOOKING_CAR', 'TEST_DRIVE_CAR', 'CHANGES', 'ALL')
     or target_status not in ('OPEN', 'PENDING', 'IN_PROCESS', 'DONE', 'CANCELLED', 'FAILED', 'ALL')
     or target_mine not in ('ALL', 'MINE', 'UNCLAIMED')
     or page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_REQUEST_QUERY';
  end if;
  kinds := case target_kind
    when 'CHANGES' then array['REPLACE_CAR', 'RELEASE_CAR']
    when 'ALL' then array['BOOKING_CAR', 'TEST_DRIVE_CAR', 'REPLACE_CAR', 'RELEASE_CAR']
    else array[target_kind] end;
  if target_branch_id is not null and not app_private.can_access_branch(organization, target_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;

  with scoped as materialized (
    select request_row.*
    from public.inventory_requests request_row
    where request_row.organization_id = organization
      and (target_branch_id is null or request_row.branch_id = target_branch_id)
      and app_private.can_access_branch(organization, request_row.branch_id)
  ), filtered as materialized (
    select scoped.* from scoped
    left join public.bookings booking_row on booking_row.id = scoped.booking_id
    left join public.customers customer_row on customer_row.id = booking_row.customer_id
    left join public.stock_units unit_row on unit_row.id = scoped.stock_unit_id
    where scoped.kind = any(kinds)
      and (target_status = 'ALL'
           or (target_status = 'OPEN' and scoped.status in ('PENDING', 'IN_PROCESS'))
           or scoped.status = target_status)
      and (target_mine = 'ALL'
           or (target_mine = 'MINE' and scoped.claimed_by = auth.uid())
           or (target_mine = 'UNCLAIMED' and scoped.claimed_by is null))
      and (search_value is null
           or booking_row.booking_number ilike '%' || search_value || '%'
           or customer_row.full_name ilike '%' || search_value || '%'
           or unit_row.vin ilike '%' || search_value || '%')
  ), paged as (
    select filtered.* from filtered
    order by
      case when filtered.status in ('PENDING', 'IN_PROCESS') then 0 else 1 end,
      case when filtered.status in ('PENDING', 'IN_PROCESS') then filtered.due_at end asc nulls last,
      case when filtered.status in ('PENDING', 'IN_PROCESS') then filtered.created_at end asc,
      filtered.closed_at desc nulls last, filtered.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'status_counts', jsonb_build_object(
      'PENDING', (select count(*) from scoped where kind = any(kinds) and status = 'PENDING'),
      'IN_PROCESS', (select count(*) from scoped where kind = any(kinds) and status = 'IN_PROCESS'),
      'DONE', (select count(*) from scoped where kind = any(kinds) and status = 'DONE'),
      'CANCELLED', (select count(*) from scoped where kind = any(kinds) and status = 'CANCELLED'),
      'FAILED', (select count(*) from scoped where kind = any(kinds) and status = 'FAILED')),
    'kind_counts', jsonb_build_object(
      'BOOKING_CAR', (select count(*) from scoped where kind = 'BOOKING_CAR' and status in ('PENDING', 'IN_PROCESS')),
      'TEST_DRIVE_CAR', (select count(*) from scoped where kind = 'TEST_DRIVE_CAR' and status in ('PENDING', 'IN_PROCESS')),
      'CHANGES', (select count(*) from scoped where kind in ('REPLACE_CAR', 'RELEASE_CAR') and status in ('PENDING', 'IN_PROCESS'))),
    'mine_open', (select count(*) from scoped where claimed_by = auth.uid() and status in ('PENDING', 'IN_PROCESS')),
    'unclaimed_open', (select count(*) from scoped where claimed_by is null and status in ('PENDING', 'IN_PROCESS')),
    'is_lead', app_private.is_inventory_lead(organization),
    'can_act', app_private.has_permission(organization, 'inventory.allocate'),
    'viewer_id', auth.uid(),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'kind', paged.kind, 'status', paged.status, 'version', paged.version,
        'branch_id', paged.branch_id,
        'branch_name', (select name from public.branches where id = paged.branch_id),
        'created_at', paged.created_at, 'due_at', paged.due_at, 'reason', paged.reason,
        'outcome_note', paged.outcome_note, 'closed_at', paged.closed_at,
        'claimed_by', paged.claimed_by, 'claimed_at', paged.claimed_at,
        'claimed_by_name', (select full_name from public.profiles where id = paged.claimed_by),
        'closed_by_name', (select full_name from public.profiles where id = paged.closed_by),
        'booking', case when paged.booking_id is null then null else (
          select jsonb_build_object(
            'id', booking_row.id, 'booking_number', booking_row.booking_number,
            'status', booking_row.status, 'expected_delivery_date', booking_row.expected_delivery_date,
            'customer_name', customer_row.full_name,
            'consultant_name', consultant_row.full_name,
            'variant_id', booking_row.variant_id,
            'vehicle', (select model_row.name || ' ' || variant_row.name from public.vehicle_variants variant_row
                        join public.vehicle_models model_row on model_row.id = variant_row.model_id
                        where variant_row.id = booking_row.variant_id),
            'color', booking_row.color,
            'cancel_requested', booking_row.cancel_requested_at is not null,
            'cancel_reason', booking_row.cancel_reason)
          from public.bookings booking_row
          left join public.customers customer_row on customer_row.id = booking_row.customer_id
          left join public.profiles consultant_row on consultant_row.id = booking_row.assigned_user_id
          where booking_row.id = paged.booking_id) end,
        'allocation', (
          select jsonb_build_object('id', allocation_row.id, 'version', allocation_row.version,
            'status', allocation_row.status, 'unit_id', unit_row.id, 'unit_version', unit_row.version,
            'vin', unit_row.vin, 'color', unit_row.color,
            'vehicle', model_row.name || ' ' || variant_row.name)
          from public.stock_allocations allocation_row
          join public.stock_units unit_row on unit_row.id = allocation_row.stock_unit_id
          join public.vehicle_variants variant_row on variant_row.id = unit_row.variant_id
          join public.vehicle_models model_row on model_row.id = variant_row.model_id
          where paged.booking_id is not null and allocation_row.booking_id = paged.booking_id
            and allocation_row.status in ('RESERVED', 'ALLOCATED')
          limit 1),
        'test_drive', case when paged.test_drive_appointment_id is null then null else (
          select jsonb_build_object('id', appointment_row.id, 'scheduled_at', appointment_row.scheduled_at,
            'status', appointment_row.status, 'customer_name', customer_row.full_name,
            'consultant_name', consultant_row.full_name)
          from public.test_drive_appointments appointment_row
          left join public.customers customer_row on customer_row.id = appointment_row.customer_id
          left join public.profiles consultant_row on consultant_row.id = appointment_row.assigned_user_id
          where appointment_row.id = paged.test_drive_appointment_id) end
      ))
      from paged
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_inventory_request_page(text, text, text, uuid, text, integer, integer) from public, anon;
grant execute on function public.get_inventory_request_page(text, text, text, uuid, text, integer, integer) to authenticated;

create or replace function public.get_inventory_request_events(target_request_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.view');
begin
  if not exists (select 1 from public.inventory_requests
                 where id = target_request_id and organization_id = organization
                   and app_private.can_access_branch(organization, branch_id)) then
    raise exception using errcode = 'P0002', message = 'INVENTORY_REQUEST_NOT_FOUND';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', event_row.id, 'event', event_row.event,
      'from_status', event_row.from_status, 'to_status', event_row.to_status, 'note', event_row.note,
      'created_at', event_row.created_at,
      'actor_name', (select full_name from public.profiles where id = event_row.actor_id))
      order by event_row.created_at, event_row.id)
    from public.inventory_request_events event_row where event_row.request_id = target_request_id
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_inventory_request_events(uuid) from public, anon;
grant execute on function public.get_inventory_request_events(uuid) to authenticated;

-- People a lead can hand a request to: active users with inventory.allocate in that branch.
create or replace function public.get_inventory_assignees(target_branch_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.view');
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', profile_row.id, 'name', profile_row.full_name, 'role', role_row.name)
      order by profile_row.full_name)
    from public.profiles profile_row
    join public.user_role_assignments assignment_row
      on assignment_row.user_id = profile_row.id and assignment_row.active
     and assignment_row.organization_id = organization
    join public.roles role_row on role_row.id = assignment_row.role_id
    where profile_row.organization_id = organization and profile_row.active and profile_row.deleted_at is null
      and role_row.role_key in ('inventory_manager', 'inventory_executive')
      and (assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
           or assignment_row.scope_branch_id = target_branch_id
           or target_branch_id = any(coalesce(assignment_row.selected_branch_ids, '{}')))
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_inventory_assignees(uuid) from public, anon;
grant execute on function public.get_inventory_assignees(uuid) to authenticated;

-- ------------------------------------------------------------------ queue actions
create or replace function app_private.lock_inventory_request(target_request_id uuid, expected_version integer, organization uuid)
returns public.inventory_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_row public.inventory_requests%rowtype;
begin
  select * into request_row from public.inventory_requests
  where id = target_request_id and organization_id = organization for update;
  if not found or not app_private.can_access_branch(organization, request_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'INVENTORY_REQUEST_NOT_FOUND';
  end if;
  if request_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'INVENTORY_REQUEST_VERSION_CONFLICT';
  end if;
  return request_row;
end;
$$;
revoke all on function app_private.lock_inventory_request(uuid, integer, uuid) from public, anon, authenticated;

create or replace function public.update_inventory_request(
  target_request_id uuid,
  expected_version integer,
  target_action text,
  target_note text default null,
  target_assignee uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.allocate');
  request_row public.inventory_requests%rowtype;
  note text := nullif(btrim(coalesce(target_note, '')), '');
  next_status text;
  event_name text;
begin
  if target_action not in ('CLAIM', 'UNCLAIM', 'REASSIGN', 'FAIL', 'NOTE', 'REOPEN') then
    raise exception using errcode = '22023', message = 'INVALID_REQUEST_ACTION';
  end if;
  request_row := app_private.lock_inventory_request(target_request_id, expected_version, organization);
  next_status := request_row.status;

  if target_action = 'CLAIM' then
    if request_row.status not in ('PENDING', 'IN_PROCESS') then
      raise exception using errcode = '23514', message = 'INVENTORY_REQUEST_CLOSED';
    end if;
    if request_row.claimed_by is not null and request_row.claimed_by <> auth.uid() then
      raise exception using errcode = 'PT409', message = 'INVENTORY_REQUEST_ALREADY_CLAIMED';
    end if;
    update public.inventory_requests
    set claimed_by = auth.uid(), claimed_at = now(), status = 'IN_PROCESS', version = version + 1, updated_at = now()
    where id = request_row.id;
    next_status := 'IN_PROCESS'; event_name := 'claimed';
  elsif target_action = 'UNCLAIM' then
    if request_row.claimed_by is distinct from auth.uid() and not app_private.is_inventory_lead(organization) then
      raise exception using errcode = '42501', message = 'INVENTORY_REQUEST_NOT_YOURS';
    end if;
    update public.inventory_requests
    set claimed_by = null, claimed_at = null, status = 'PENDING', version = version + 1, updated_at = now()
    where id = request_row.id and status in ('PENDING', 'IN_PROCESS');
    next_status := 'PENDING'; event_name := 'unclaimed';
  elsif target_action = 'REASSIGN' then
    if not app_private.is_inventory_lead(organization) then
      raise exception using errcode = '42501', message = 'INVENTORY_LEAD_REQUIRED';
    end if;
    if request_row.status not in ('PENDING', 'IN_PROCESS') then
      raise exception using errcode = '23514', message = 'INVENTORY_REQUEST_CLOSED';
    end if;
    if target_assignee is null or not exists (
      select 1 from jsonb_array_elements(public.get_inventory_assignees(request_row.branch_id)) person
      where (person ->> 'id')::uuid = target_assignee) then
      raise exception using errcode = '22023', message = 'INVENTORY_ASSIGNEE_INVALID';
    end if;
    update public.inventory_requests
    set claimed_by = target_assignee, claimed_at = now(), status = 'IN_PROCESS', version = version + 1, updated_at = now()
    where id = request_row.id;
    next_status := 'IN_PROCESS'; event_name := 'reassigned';
    note := coalesce(note || ' · ', '') || 'to ' || (select full_name from public.profiles where id = target_assignee);
  elsif target_action = 'FAIL' then
    if request_row.status not in ('PENDING', 'IN_PROCESS') then
      raise exception using errcode = '23514', message = 'INVENTORY_REQUEST_CLOSED';
    end if;
    if note is null or char_length(note) < 5 then
      raise exception using errcode = '22023', message = 'INVENTORY_REQUEST_REASON_REQUIRED';
    end if;
    update public.inventory_requests
    set status = 'FAILED', outcome_note = note, closed_by = auth.uid(), closed_at = now(),
        version = version + 1, updated_at = now()
    where id = request_row.id;
    next_status := 'FAILED'; event_name := 'failed';
  elsif target_action = 'REOPEN' then
    if request_row.status <> 'FAILED' then
      raise exception using errcode = '23514', message = 'INVENTORY_REQUEST_NOT_FAILED';
    end if;
    update public.inventory_requests
    set status = 'PENDING', claimed_by = null, claimed_at = null, closed_by = null, closed_at = null,
        version = version + 1, updated_at = now()
    where id = request_row.id;
    next_status := 'PENDING'; event_name := 'reopened';
  else
    if note is null then
      raise exception using errcode = '22023', message = 'INVENTORY_REQUEST_NOTE_REQUIRED';
    end if;
    update public.inventory_requests set version = version + 1, updated_at = now() where id = request_row.id;
    event_name := 'note';
  end if;

  insert into public.inventory_request_events (organization_id, request_id, event, from_status, to_status, actor_id, note)
  values (organization, request_row.id, event_name, request_row.status, next_status, auth.uid(), note);
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'inventory_request.' || event_name, 'inventory_request', request_row.id::text,
          request_row.branch_id, jsonb_build_object('kind', request_row.kind, 'note', note,
            'from_status', request_row.status, 'to_status', next_status));
  return jsonb_build_object('id', request_row.id, 'status', next_status,
    'version', (select version from public.inventory_requests where id = request_row.id));
end;
$$;
revoke all on function public.update_inventory_request(uuid, integer, text, text, uuid) from public, anon;
grant execute on function public.update_inventory_request(uuid, integer, text, text, uuid) to authenticated;

-- ------------------------------------------------------------------ replace the car
create or replace function public.replace_stock_allocation(
  target_allocation_id uuid,
  expected_allocation_version bigint,
  target_new_unit_id uuid,
  expected_new_unit_version bigint,
  target_reason text,
  target_note text,
  target_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.inventory_actor_org('inventory.allocate');
  allocation_row public.stock_allocations%rowtype;
  old_unit public.stock_units%rowtype;
  new_unit public.stock_units%rowtype;
  booking_row public.bookings%rowtype;
  new_allocation_id uuid;
  reason_label text;
  note text := nullif(btrim(coalesce(target_note, '')), '');
  damaged boolean := target_reason = 'DAMAGED';
begin
  reason_label := case target_reason
    when 'CUSTOMER_CHANGE' then 'Customer changed colour or variant'
    when 'DAMAGED' then 'Car damaged or failed PDI'
    when 'WRONG_CAR' then 'Wrong car allocated'
    when 'SWAP' then 'Swapped with another booking'
    when 'OTHER' then 'Other'
  end;
  if reason_label is null or target_request_id is null then
    raise exception using errcode = '22023', message = 'INVALID_REPLACE_REQUEST';
  end if;
  if target_reason = 'OTHER' and (note is null or char_length(note) < 5) then
    raise exception using errcode = '22023', message = 'REPLACE_REASON_REQUIRED';
  end if;

  select * into allocation_row from public.stock_allocations
  where id = target_allocation_id and organization_id = organization for update;
  if not found or allocation_row.status not in ('RESERVED', 'ALLOCATED') or allocation_row.booking_id is null then
    raise exception using errcode = 'P0002', message = 'STOCK_ALLOCATION_NOT_FOUND';
  end if;
  if allocation_row.version <> expected_allocation_version then
    raise exception using errcode = 'PT409', message = 'ALLOCATION_VERSION_CONFLICT';
  end if;
  select * into old_unit from public.stock_units where id = allocation_row.stock_unit_id for update;
  select * into new_unit from public.stock_units where id = target_new_unit_id and organization_id = organization for update;
  select * into booking_row from public.bookings where id = allocation_row.booking_id for update;
  if new_unit.id is null or new_unit.deleted_at is not null then
    raise exception using errcode = 'P0002', message = 'STOCK_UNIT_NOT_FOUND';
  end if;
  if new_unit.version <> expected_new_unit_version then
    raise exception using errcode = 'PT409', message = 'STOCK_VERSION_CONFLICT';
  end if;
  if new_unit.id = old_unit.id or new_unit.status <> 'AVAILABLE' or new_unit.stock_class <> 'SALE' then
    raise exception using errcode = '22023', message = 'STOCK_NOT_AVAILABLE';
  end if;
  if new_unit.branch_id <> allocation_row.branch_id then
    raise exception using errcode = '23514', message = 'STOCK_ALLOCATION_BRANCH_MISMATCH';
  end if;
  if not app_private.can_access_branch(organization, allocation_row.branch_id) then
    raise exception using errcode = '42501', message = 'INVENTORY_ALLOCATION_DENIED';
  end if;

  perform set_config('app.inventory_replacing', 'on', true);
  update public.stock_allocations
  set status = 'RELEASED', released_at = now(), released_by = auth.uid(),
      release_reason = 'Replaced: ' || reason_label || coalesce(' · ' || note, ''),
      version = version + 1, updated_at = now()
  where id = allocation_row.id;
  update public.stock_units
  set status = case when damaged then 'HOLD' else 'AVAILABLE' end,
      hold_reason = case when damaged then left('Damaged / failed PDI' || coalesce(': ' || note, ''), 300) else hold_reason end,
      version = version + 1, updated_at = now(), updated_by = auth.uid()
  where id = old_unit.id;
  insert into public.stock_allocations (organization_id, branch_id, stock_unit_id, booking_id, allocation_method, status, allocated_by)
  values (organization, allocation_row.branch_id, new_unit.id, allocation_row.booking_id, 'MANUAL', 'ALLOCATED', auth.uid())
  returning id into new_allocation_id;
  update public.stock_units
  set status = 'ALLOCATED', version = version + 1, updated_at = now(), updated_by = auth.uid()
  where id = new_unit.id;
  perform set_config('app.inventory_replacing', '', true);

  insert into public.stock_movements (organization_id, stock_unit_id, from_branch_id, to_branch_id, movement_type, reason, moved_by)
  values (organization, old_unit.id, old_unit.branch_id, old_unit.branch_id, 'ALLOCATION_RELEASE',
          'Replaced on ' || booking_row.booking_number || ': ' || reason_label, auth.uid()),
         (organization, new_unit.id, new_unit.branch_id, new_unit.branch_id, 'ALLOCATION',
          'Replacement for ' || old_unit.vin || ' on ' || booking_row.booking_number, auth.uid());
  insert into public.booking_status_history (organization_id, booking_id, from_status, to_status, changed_by, reason)
  values (organization, booking_row.id, booking_row.status, booking_row.status, auth.uid(),
          'Car replaced: ' || old_unit.vin || ' -> ' || new_unit.vin || ' (' || reason_label || ')');
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, request_id, metadata)
  values (organization, auth.uid(), 'inventory.allocation_replaced', 'stock_allocation', new_allocation_id::text,
          allocation_row.branch_id, target_request_id,
          jsonb_build_object('booking_id', booking_row.id, 'old_unit', old_unit.vin, 'new_unit', new_unit.vin,
            'reason', target_reason, 'note', note, 'old_unit_on_hold', damaged));
  return jsonb_build_object('allocation_id', new_allocation_id, 'old_vin', old_unit.vin, 'new_vin', new_unit.vin,
    'old_unit_status', case when damaged then 'HOLD' else 'AVAILABLE' end);
end;
$$;
revoke all on function public.replace_stock_allocation(uuid, bigint, uuid, bigint, text, text, uuid) from public, anon;
grant execute on function public.replace_stock_allocation(uuid, bigint, uuid, bigint, text, text, uuid) to authenticated;
