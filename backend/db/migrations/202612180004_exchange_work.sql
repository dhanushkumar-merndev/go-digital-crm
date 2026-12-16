-- Exchange desk work (owner plan 2026-12-16). Every change goes through these functions:
-- exchange.manage, the case's branch, and -- for anyone below Exchange Manager -- the case must be
-- theirs. Sales asks for a valuation and records the customer's answer (exchange.request, a lead or
-- booking they can see). A stale version is refused with PT409. Each change is written to the case
-- timeline and audit_logs; the steps a customer cares about also reach the Customer 360 timeline and
-- the Sales Consultant who asked.
--
--   request_exchange_valuation    Sales: value the old car, from the lead or the booking
--   update_exchange_case_work     take / release / assign / note / follow-up / priority / reopen
--   assign_exchange_cases         bulk assign (Exchange Manager)
--   schedule_exchange_inspection  when and where the car is inspected
--   save_exchange_inspection      the points, car details, background checks; complete it
--   propose_exchange_price        market value, refurbishment, the price; above the limit -> approval
--   decide_exchange_approval      Exchange Manager approves (optionally at a changed price) or sends back
--   make_exchange_offer           the offer and how long it stands; again to revise or after a re-check
--   answer_exchange_offer         the customer accepted or declined (desk or Sales)
--   set_exchange_papers           papers received / not needed / open, with the file
--   complete_exchange_pickup      old car taken in: re-check, loan payoff, credit to the booking
--   record_exchange_rc_transfer   RC transfer filed, then transferred: completed, car to the used-car yard
--   close_exchange_case           cancelled with a reason; after pickup the Manager only, credit reversed
--   save_exchange_settings        Exchange Manager

-- ------------------------------------------------------------------ shared
create or replace function app_private.lock_exchange_case(
  target_case_id uuid, expected_version bigint, organization uuid, require_owner boolean default true
)
returns public.exchange_cases
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.exchange_cases%rowtype;
begin
  select * into case_row from public.exchange_cases
  where id = target_case_id and organization_id = organization and deleted_at is null for update;
  if not found or not app_private.can_access_branch(organization, case_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'EXCHANGE_CASE_NOT_FOUND';
  end if;
  if expected_version is not null and case_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'EXCHANGE_CASE_VERSION_CONFLICT';
  end if;
  if require_owner and not app_private.is_exchange_lead(organization)
     and case_row.assigned_user_id is distinct from auth.uid() then
    raise exception using errcode = '42501', message = 'EXCHANGE_CASE_NOT_YOURS';
  end if;
  return case_row;
end;
$$;
revoke all on function app_private.lock_exchange_case(uuid, bigint, uuid, boolean) from public, anon, authenticated;

create or replace function app_private.require_exchange_status(case_row public.exchange_cases, allowed text[])
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if case_row.status = any(allowed) then
    return;
  end if;
  raise exception using errcode = '23514', message = case
    when case_row.status in ('CANCELLED', 'REJECTED') then 'EXCHANGE_CASE_CLOSED'
    when case_row.status = 'COMPLETED' then 'EXCHANGE_CASE_COMPLETED'
    else 'EXCHANGE_STEP_NOT_ALLOWED' end;
end;
$$;

create or replace function app_private.exchange_audit(case_row public.exchange_cases, target_action text, target_metadata jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (case_row.organization_id, auth.uid(), 'exchange_case.' || target_action, 'exchange_case',
    case_row.id::text, case_row.branch_id, coalesce(target_metadata, '{}'::jsonb));
$$;
revoke all on function app_private.exchange_audit(public.exchange_cases, text, jsonb) from public, anon, authenticated;

-- A step the customer's history should show, plus a note to the Sales Consultant who asked (and the
-- booking's consultant when that is someone else).
create or replace function app_private.exchange_customer_step(
  case_row public.exchange_cases, target_stage text, target_title text, target_body text, notify_sales boolean
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  consultant uuid;
begin
  insert into public.activities (organization_id, customer_id, lead_id, activity_type, actor_id, metadata)
  values (case_row.organization_id, case_row.customer_id, case_row.lead_id, 'EXCHANGE_' || target_stage,
    auth.uid(), jsonb_build_object('exchange_case_id', case_row.id, 'case_number', case_row.case_number,
      'booking_id', case_row.booking_id, 'title', target_title, 'detail', target_body));
  if not notify_sales then
    return;
  end if;
  select assigned_user_id into consultant from public.bookings where id = case_row.booking_id;
  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type,
    resource_id, dedupe_key)
  select case_row.organization_id, person.id, 'exchange.' || lower(target_stage), target_title, target_body,
    'exchange_case', case_row.id,
    'exchange:' || case_row.id || ':' || lower(target_stage) || ':' || case_row.version || ':' || person.id
  from (select distinct unnest(array[case_row.requested_by, consultant]) as id) person
  join public.profiles profile_row on profile_row.id = person.id
  where person.id is not null and person.id is distinct from auth.uid()
    and profile_row.active and profile_row.deleted_at is null
    and profile_row.organization_id = case_row.organization_id
  on conflict do nothing;
end;
$$;
revoke all on function app_private.exchange_customer_step(public.exchange_cases, text, text, text, boolean) from public, anon, authenticated;

create or replace function app_private.exchange_case_result(target_case_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('id', id, 'status', status, 'version', version, 'case_number', case_number,
    'assigned_user_id', assigned_user_id, 'offer_approval', offer_approval, 'credit_amount', credit_amount)
  from public.exchange_cases where id = target_case_id;
$$;
revoke all on function app_private.exchange_case_result(uuid) from public, anon, authenticated;

-- A file attached to the case must have been uploaded for this case.
create or replace function app_private.require_exchange_file(case_row public.exchange_cases, target_file_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if target_file_id is null or not exists (
    select 1 from public.object_files file_row
    where file_row.id = target_file_id and file_row.organization_id = case_row.organization_id
      and file_row.resource_type = 'exchange_case' and file_row.resource_id = case_row.id
      and file_row.deleted_at is null) then
    raise exception using errcode = '22023', message = 'EXCHANGE_FILE_INVALID';
  end if;
end;
$$;
revoke all on function app_private.require_exchange_file(public.exchange_cases, uuid) from public, anon, authenticated;

create or replace function app_private.exchange_rupees(target_value numeric)
returns text
language sql
immutable
set search_path = ''
as $$
  select '₹' || to_char(coalesce(target_value, 0), 'FM99,99,99,990');
$$;

-- ------------------------------------------------------------------ Sales asks for a valuation
-- From a lead (before booking) or a booking. The old car is one the customer already has on record
-- (target_vehicle_id) or is described in target_vehicle: registration, brand, model, variant,
-- model_year, fuel_type, transmission, odometer_km, ownership, colour.
create or replace function public.request_exchange_valuation(
  target_lead_id uuid,
  target_booking_id uuid,
  target_vehicle_id uuid,
  target_vehicle jsonb,
  target_expected_value numeric,
  target_note text,
  target_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.request');
  lead_row public.leads%rowtype;
  booking_row public.bookings%rowtype;
  case_row public.exchange_cases%rowtype;
  vehicle_row public.customer_vehicles%rowtype;
  customer uuid;
  branch uuid;
  note text := nullif(btrim(coalesce(target_note, '')), '');
  in_reg text := nullif(upper(btrim(coalesce(target_vehicle->>'registration', ''))), '');
  in_brand text := nullif(btrim(coalesce(target_vehicle->>'brand', '')), '');
  in_model text := nullif(btrim(coalesce(target_vehicle->>'model', '')), '');
  in_variant text := nullif(btrim(coalesce(target_vehicle->>'variant', '')), '');
  in_fuel text := nullif(btrim(coalesce(target_vehicle->>'fuel_type', '')), '');
  in_ownership text := nullif(btrim(coalesce(target_vehicle->>'ownership', '')), '');
  in_colour text := nullif(btrim(coalesce(target_vehicle->>'colour', '')), '');
  in_transmission text := nullif(upper(btrim(coalesce(target_vehicle->>'transmission', ''))), '');
  in_year integer;
  in_km integer;
  existing jsonb;
begin
  if target_request_id is null or (target_lead_id is null and target_booking_id is null)
     or char_length(coalesce(note, '')) > 2000
     or (target_expected_value is not null and target_expected_value not between 1 and 100000000)
     or (target_vehicle is not null and jsonb_typeof(target_vehicle) <> 'object')
     or (in_transmission is not null and in_transmission not in ('MANUAL', 'AUTOMATIC', 'AMT', 'CVT', 'DCT', 'EV'))
     or char_length(coalesce(in_reg, '')) > 24 or char_length(coalesce(in_brand, '')) > 100
     or char_length(coalesce(in_model, '')) > 100 or char_length(coalesce(in_variant, '')) > 120
     or char_length(coalesce(in_colour, '')) > 60 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_REQUEST';
  end if;
  begin
    in_year := nullif(target_vehicle->>'model_year', '')::integer;
    in_km := nullif(target_vehicle->>'odometer_km', '')::integer;
  exception when others then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_REQUEST';
  end;
  if (in_year is not null and in_year not between 1980 and extract(year from now())::integer + 1)
     or (in_km is not null and in_km not between 0 and 5000000) then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_REQUEST';
  end if;

  -- The same request again returns what it made the first time.
  select jsonb_build_object('id', a.resource_id::uuid, 'replayed', true) into existing
  from public.audit_logs a
  where a.organization_id = organization and a.action = 'exchange_case.requested'
    and a.request_id = target_request_id and a.actor_id = auth.uid();
  if existing is not null then
    return app_private.exchange_case_result((existing->>'id')::uuid) || jsonb_build_object('replayed', true);
  end if;

  if target_booking_id is not null then
    select * into booking_row from public.bookings
    where id = target_booking_id and organization_id = organization and deleted_at is null for update;
    if not found or not app_private.can_access_record(organization, booking_row.branch_id, booking_row.team_id,
                                                      booking_row.assigned_user_id) then
      raise exception using errcode = 'P0002', message = 'EXCHANGE_BOOKING_NOT_FOUND';
    end if;
    if booking_row.status not in ('CONFIRMED', 'AWAITING_ALLOCATION', 'ALLOCATED', 'READY_FOR_DELIVERY') then
      raise exception using errcode = '23514', message = 'EXCHANGE_BOOKING_NOT_ACTIVE';
    end if;
    customer := booking_row.customer_id;
    branch := booking_row.branch_id;
    target_lead_id := coalesce(target_lead_id, booking_row.lead_id);
  end if;
  if target_lead_id is not null then
    select * into lead_row from public.leads
    where id = target_lead_id and organization_id = organization and deleted_at is null for update;
    if not found or (booking_row.id is null and not app_private.can_access_record(organization, lead_row.branch_id,
                                                      lead_row.team_id, lead_row.assigned_user_id)) then
      raise exception using errcode = 'P0002', message = 'EXCHANGE_LEAD_NOT_FOUND';
    end if;
    if booking_row.id is null then
      if lead_row.lifecycle_status = 'Lost' then
        raise exception using errcode = '23514', message = 'EXCHANGE_LEAD_LOST';
      end if;
      if lead_row.customer_id is null then
        raise exception using errcode = '23514', message = 'EXCHANGE_LEAD_NEEDS_CUSTOMER';
      end if;
      customer := lead_row.customer_id;
      branch := lead_row.branch_id;
    end if;
  end if;
  if branch is null then
    raise exception using errcode = '23514', message = 'EXCHANGE_LEAD_NEEDS_BRANCH';
  end if;

  if exists (select 1 from public.exchange_cases c
             where c.organization_id = organization and c.deleted_at is null
               and c.status not in ('CANCELLED', 'REJECTED', 'COMPLETED')
               and ((booking_row.id is not null and c.booking_id = booking_row.id)
                    or (target_lead_id is not null and c.lead_id = target_lead_id))) then
    raise exception using errcode = 'PT409', message = 'EXCHANGE_ALREADY_OPEN';
  end if;

  if target_vehicle_id is not null then
    select * into vehicle_row from public.customer_vehicles
    where id = target_vehicle_id and organization_id = organization and customer_id = customer for update;
    if not found then
      raise exception using errcode = '23514', message = 'EXCHANGE_VEHICLE_MISMATCH';
    end if;
    update public.customer_vehicles set
      registration = coalesce(in_reg, customer_vehicles.registration),
      normalized_registration = case when in_reg is null then customer_vehicles.normalized_registration
                                     else app_private.normalize_inventory_identifier(in_reg) end,
      brand = coalesce(in_brand, customer_vehicles.brand), model = coalesce(in_model, customer_vehicles.model),
      variant = coalesce(in_variant, customer_vehicles.variant), model_year = coalesce(in_year, customer_vehicles.model_year),
      fuel_type = coalesce(in_fuel, customer_vehicles.fuel_type), odometer_km = coalesce(in_km, customer_vehicles.odometer_km),
      ownership = coalesce(in_ownership, customer_vehicles.ownership),
      transmission = coalesce(in_transmission, customer_vehicles.transmission)
    where id = vehicle_row.id returning * into vehicle_row;
  else
    if in_reg is null or in_brand is null or in_model is null or in_year is null or in_km is null then
      raise exception using errcode = '22023', message = 'EXCHANGE_VEHICLE_DETAILS_REQUIRED';
    end if;
    insert into public.customer_vehicles (organization_id, customer_id, registration, normalized_registration,
      brand, model, variant, model_year, fuel_type, transmission, odometer_km, ownership)
    values (organization, customer, in_reg, app_private.normalize_inventory_identifier(in_reg),
      in_brand, in_model, in_variant, in_year, in_fuel, in_transmission, in_km, in_ownership)
    returning * into vehicle_row;
  end if;
  if vehicle_row.registration is null or vehicle_row.brand is null or vehicle_row.model is null then
    raise exception using errcode = '22023', message = 'EXCHANGE_VEHICLE_DETAILS_REQUIRED';
  end if;

  perform app_private.ensure_exchange_defaults(organization);
  insert into public.exchange_cases (organization_id, branch_id, booking_id, lead_id, customer_id, status,
    vehicle_id, fuel_type, ownership, odometer_km, transmission, colour, customer_expected_value, priority,
    notes, created_by, requested_by, last_activity_at)
  values (organization, branch, booking_row.id, target_lead_id, customer, 'REQUESTED', vehicle_row.id,
    vehicle_row.fuel_type, vehicle_row.ownership, vehicle_row.odometer_km,
    case when upper(vehicle_row.transmission) in ('MANUAL', 'AUTOMATIC', 'AMT', 'CVT', 'DCT', 'EV') then upper(vehicle_row.transmission) end,
    in_colour, target_expected_value, 'NORMAL', note, auth.uid(), auth.uid(), now())
  returning * into case_row;
  perform app_private.ensure_exchange_inspection(case_row.id);
  perform app_private.ensure_exchange_papers(case_row.id);

  -- The lead remembers the exchange (its requirements are what the next booking reads).
  if target_lead_id is not null then
    insert into public.lead_requirements (lead_id, organization_id, exchange_required, exchange_vehicle_id,
      expected_exchange_value, updated_by)
    values (target_lead_id, organization, true, vehicle_row.id, target_expected_value, auth.uid())
    on conflict (lead_id) do update set exchange_required = true, exchange_vehicle_id = excluded.exchange_vehicle_id,
      expected_exchange_value = coalesce(excluded.expected_exchange_value, lead_requirements.expected_exchange_value),
      version = lead_requirements.version + 1, updated_by = auth.uid(), updated_at = now();
  end if;
  if booking_row.id is not null and not coalesce(booking_row.exchange_required, false) then
    update public.bookings set exchange_required = true where id = booking_row.id;
  end if;

  perform app_private.log_exchange_event(case_row, 'opened', null, 'REQUESTED', note,
    jsonb_build_object('from', case when booking_row.id is null then 'lead' else 'booking' end));
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, request_id, metadata)
  values (organization, auth.uid(), 'exchange_case.requested', 'exchange_case', case_row.id::text, branch,
    target_request_id, jsonb_build_object('lead_id', target_lead_id, 'booking_id', booking_row.id,
      'vehicle_id', vehicle_row.id, 'expected_value', target_expected_value));
  perform app_private.exchange_customer_step(case_row, 'REQUESTED', 'Old car valuation asked',
    coalesce(app_private.exchange_vehicle_label(case_row), 'The old car') || ' sent to the Exchange desk'
      || coalesce(' · customer expects ' || app_private.exchange_rupees(target_expected_value), '') || '.', false);
  perform app_private.notify_exchange(case_row,
    array(select app_private.exchange_desk_users(organization, branch)),
    'case_opened', 'Old car to value: ' || case_row.case_number,
    coalesce(app_private.exchange_vehicle_label(case_row), 'An old car') || ' · ' || coalesce(vehicle_row.registration, '')
      || '. Take the case and book an inspection.',
    'opened');
  return app_private.exchange_case_result(case_row.id) || jsonb_build_object('replayed', false);
end;
$$;
revoke all on function public.request_exchange_valuation(uuid, uuid, uuid, jsonb, numeric, text, uuid) from public, anon;
grant execute on function public.request_exchange_valuation(uuid, uuid, uuid, jsonb, numeric, text, uuid) to authenticated;

-- ------------------------------------------------------------------ work on the case
create or replace function public.update_exchange_case_work(
  target_case_id uuid,
  expected_version bigint,
  target_action text,
  target_note text default null,
  target_assignee uuid default null,
  target_followup_at timestamptz default null,
  target_priority text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  lead boolean := app_private.is_exchange_lead(organization);
  case_row public.exchange_cases%rowtype;
  note text := nullif(btrim(coalesce(target_note, '')), '');
  event_name text;
  assignee_name text;
  open_statuses text[] := array['REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED', 'PICKED_UP'];
  previous_status text;
begin
  if target_action not in ('TAKE', 'RELEASE', 'ASSIGN', 'NOTE', 'FOLLOWUP', 'PRIORITY', 'REOPEN')
     or char_length(coalesce(note, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_ACTION';
  end if;
  case_row := app_private.lock_exchange_case(target_case_id, expected_version, organization,
    target_action in ('NOTE', 'FOLLOWUP', 'PRIORITY'));

  if target_action = 'TAKE' then
    perform app_private.require_exchange_status(case_row, open_statuses);
    if case_row.assigned_user_id is not null and case_row.assigned_user_id <> auth.uid() then
      raise exception using errcode = 'PT409', message = 'EXCHANGE_CASE_ALREADY_TAKEN';
    end if;
    update public.exchange_cases set assigned_user_id = auth.uid(), claimed_at = now(),
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'taken';
  elsif target_action = 'RELEASE' then
    if case_row.assigned_user_id is distinct from auth.uid() and not lead then
      raise exception using errcode = '42501', message = 'EXCHANGE_CASE_NOT_YOURS';
    end if;
    perform app_private.require_exchange_status(case_row, open_statuses);
    update public.exchange_cases set assigned_user_id = null, claimed_at = null,
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'released';
  elsif target_action = 'ASSIGN' then
    if not lead then
      raise exception using errcode = '42501', message = 'EXCHANGE_LEAD_REQUIRED';
    end if;
    perform app_private.require_exchange_status(case_row, open_statuses);
    if target_assignee is null or not exists (
      select 1 from app_private.exchange_desk_users(organization, case_row.branch_id) person where person = target_assignee) then
      raise exception using errcode = '22023', message = 'EXCHANGE_ASSIGNEE_INVALID';
    end if;
    update public.exchange_cases set assigned_user_id = target_assignee, claimed_at = now(),
      version = version + 1, updated_at = now() where id = case_row.id;
    select full_name into assignee_name from public.profiles where id = target_assignee;
    note := coalesce(note || ' · ', '') || 'to ' || assignee_name;
    event_name := 'assigned';
    perform app_private.notify_exchange(case_row, array[target_assignee], 'assigned', 'Exchange assigned to you',
      case_row.case_number || coalesce(' (' || app_private.exchange_vehicle_label(case_row) || ')', '')
        || ' is now yours' || coalesce(': ' || nullif(btrim(target_note), ''), '.'),
      'assigned:' || (case_row.version + 1));
  elsif target_action = 'FOLLOWUP' then
    if case_row.status in ('CANCELLED', 'REJECTED', 'COMPLETED') then
      raise exception using errcode = '23514', message = 'EXCHANGE_CASE_CLOSED';
    end if;
    if target_followup_at is not null and (target_followup_at < now() - interval '1 day' or target_followup_at > now() + interval '180 days') then
      raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_FOLLOWUP';
    end if;
    update public.exchange_cases set next_followup_at = target_followup_at, followup_note = note,
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := case when target_followup_at is null then 'followup_cleared' else 'followup_set' end;
  elsif target_action = 'PRIORITY' then
    if target_priority is null or target_priority not in ('LOW', 'NORMAL', 'HIGH', 'URGENT') then
      raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_ACTION';
    end if;
    update public.exchange_cases set priority = target_priority, version = version + 1, updated_at = now()
    where id = case_row.id;
    event_name := 'priority';
    note := coalesce(note || ' · ', '') || initcap(lower(target_priority));
  elsif target_action = 'REOPEN' then
    if not lead then
      raise exception using errcode = '42501', message = 'EXCHANGE_LEAD_REQUIRED';
    end if;
    if case_row.status not in ('CANCELLED', 'REJECTED') then
      raise exception using errcode = '23514', message = 'EXCHANGE_CASE_NOT_CLOSED';
    end if;
    if note is null then
      raise exception using errcode = '22023', message = 'EXCHANGE_REASON_REQUIRED';
    end if;
    if exists (select 1 from public.bookings where id = case_row.booking_id and (status in ('CANCELLED', 'DELIVERED') or deleted_at is not null)) then
      raise exception using errcode = '23514', message = 'EXCHANGE_BOOKING_NOT_ACTIVE';
    end if;
    -- Back to the step before it closed; a declined offer goes back to Ready to offer.
    previous_status := case when case_row.status = 'REJECTED' then 'EVALUATED'
                            when case_row.inspected_at is not null and case_row.proposed_value is not null then 'EVALUATED'
                            when case_row.inspection_at is not null then 'INSPECTION_SCHEDULED'
                            else 'REQUESTED' end;
    update public.exchange_cases
    set status = previous_status, close_reason = null, closed_at = null, closed_by = null,
        rejection_reason = null, decided_at = null, decided_by = null,
        version = version + 1, updated_at = now()
    where id = case_row.id;
    perform app_private.ensure_exchange_inspection(case_row.id);
    perform app_private.ensure_exchange_papers(case_row.id);
    event_name := 'reopened';
  else
    if note is null then
      raise exception using errcode = '22023', message = 'EXCHANGE_NOTE_REQUIRED';
    end if;
    update public.exchange_cases set version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'note';
  end if;

  perform app_private.log_exchange_event(case_row, event_name, case_row.status,
    (select status from public.exchange_cases where id = case_row.id), note,
    jsonb_build_object('followup_at', target_followup_at, 'assignee', target_assignee));
  perform app_private.exchange_audit(case_row, event_name, jsonb_build_object('note', note,
    'assignee', target_assignee, 'followup_at', target_followup_at, 'priority', target_priority));
  return app_private.exchange_case_result(case_row.id);
end;
$$;
revoke all on function public.update_exchange_case_work(uuid, bigint, text, text, uuid, timestamptz, text) from public, anon;
grant execute on function public.update_exchange_case_work(uuid, bigint, text, text, uuid, timestamptz, text) to authenticated;

create or replace function public.assign_exchange_cases(target_case_ids uuid[], target_assignee uuid, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  target uuid;
  case_row public.exchange_cases%rowtype;
  assigned integer := 0;
  skipped integer := 0;
begin
  if not app_private.is_exchange_lead(organization) then
    raise exception using errcode = '42501', message = 'EXCHANGE_LEAD_REQUIRED';
  end if;
  if target_case_ids is null or cardinality(target_case_ids) = 0 or cardinality(target_case_ids) > 100 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_ACTION';
  end if;
  foreach target in array target_case_ids loop
    select * into case_row from public.exchange_cases
    where id = target and organization_id = organization and deleted_at is null for update;
    if not found or not app_private.can_access_branch(organization, case_row.branch_id)
       or case_row.status not in ('REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED', 'PICKED_UP')
       or not exists (select 1 from app_private.exchange_desk_users(organization, case_row.branch_id) person
                      where person = target_assignee) then
      skipped := skipped + 1;
      continue;
    end if;
    perform public.update_exchange_case_work(case_row.id, case_row.version, 'ASSIGN', target_note, target_assignee);
    assigned := assigned + 1;
  end loop;
  return jsonb_build_object('assigned', assigned, 'skipped', skipped);
end;
$$;
revoke all on function public.assign_exchange_cases(uuid[], uuid, text) from public, anon;
grant execute on function public.assign_exchange_cases(uuid[], uuid, text) to authenticated;

-- ------------------------------------------------------------------ inspection
create or replace function public.schedule_exchange_inspection(
  target_case_id uuid,
  expected_version bigint,
  target_at timestamptz,
  target_place text,
  target_address text default null,
  target_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  case_row public.exchange_cases%rowtype;
  place text := upper(btrim(coalesce(target_place, '')));
  address text := nullif(btrim(coalesce(target_address, '')), '');
  note text := nullif(btrim(coalesce(target_note, '')), '');
  event_name text;
begin
  if target_at is null or target_at < now() - interval '1 day' or target_at > now() + interval '90 days'
     or place not in ('SHOWROOM', 'CUSTOMER_LOCATION', 'OTHER')
     or (place <> 'SHOWROOM' and address is null)
     or char_length(coalesce(address, '')) > 300 or char_length(coalesce(note, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_INSPECTION';
  end if;
  case_row := app_private.lock_exchange_case(target_case_id, expected_version, organization);
  perform app_private.require_exchange_status(case_row, array['REQUESTED', 'INSPECTION_SCHEDULED']);
  if case_row.inspected_at is not null then
    raise exception using errcode = '23514', message = 'EXCHANGE_ALREADY_INSPECTED';
  end if;
  event_name := case when case_row.inspection_at is null then 'inspection_booked' else 'inspection_moved' end;
  update public.exchange_cases
  set status = 'INSPECTION_SCHEDULED', inspection_at = target_at, inspection_place = place,
      inspection_address = address,
      assigned_user_id = coalesce(assigned_user_id, auth.uid()),
      claimed_at = coalesce(claimed_at, now()),
      version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_exchange_event(case_row, event_name, case_row.status, 'INSPECTION_SCHEDULED',
    concat_ws(' · ', to_char(target_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI'),
      initcap(replace(lower(place), '_', ' ')), address, note),
    jsonb_build_object('at', target_at, 'place', place));
  perform app_private.exchange_audit(case_row, event_name, jsonb_build_object('at', target_at, 'place', place, 'address', address));
  perform app_private.exchange_customer_step(case_row, 'INSPECTION_BOOKED', 'Old car inspection booked',
    case_row.case_number || ': inspection on ' || to_char(target_at at time zone 'Asia/Kolkata', 'DD Mon, HH24:MI')
      || case when place = 'SHOWROOM' then ' at the showroom' else ' at ' || address end || '.', true);
  return app_private.exchange_case_result(case_row.id);
end;
$$;
revoke all on function public.schedule_exchange_inspection(uuid, bigint, timestamptz, text, text, text) from public, anon;
grant execute on function public.schedule_exchange_inspection(uuid, bigint, timestamptz, text, text, text) to authenticated;

-- target_inspection: {items: [{code, grade, note}], condition_grade, note, photo_file_ids,
--   vehicle: {registration, variant, model_year, fuel_type, transmission, colour, odometer_km, owners_count},
--   checks: {rc_verified, insurance_type, insurance_valid_until, insurance_claims, hypothecated,
--            loan_bank, loan_outstanding, challan_amount},
--   complete: true when the inspection is done (every point graded, checks answered)}
create or replace function public.save_exchange_inspection(target_case_id uuid, expected_version bigint, target_inspection jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  case_row public.exchange_cases%rowtype;
  item jsonb;
  vehicle jsonb := coalesce(target_inspection->'vehicle', '{}'::jsonb);
  checks jsonb := coalesce(target_inspection->'checks', '{}'::jsonb);
  photo_ids uuid[];
  photo uuid;
  complete boolean := coalesce((target_inspection->>'complete')::boolean, false);
  in_grade text := nullif(upper(btrim(coalesce(target_inspection->>'condition_grade', ''))), '');
  in_note text := nullif(btrim(coalesce(target_inspection->>'note', '')), '');
  missing integer;
  saved public.exchange_cases%rowtype;
begin
  if target_inspection is null or jsonb_typeof(target_inspection) <> 'object'
     or jsonb_typeof(coalesce(target_inspection->'items', '[]'::jsonb)) <> 'array'
     or jsonb_array_length(coalesce(target_inspection->'items', '[]'::jsonb)) > 60
     or (in_grade is not null and in_grade not in ('EXCELLENT', 'GOOD', 'AVERAGE', 'POOR'))
     or char_length(coalesce(in_note, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_INSPECTION';
  end if;
  case_row := app_private.lock_exchange_case(target_case_id, expected_version, organization);
  perform app_private.require_exchange_status(case_row, array['REQUESTED', 'INSPECTION_SCHEDULED']);
  if case_row.inspected_at is not null and case_row.proposed_value is not null then
    raise exception using errcode = '23514', message = 'EXCHANGE_ALREADY_PRICED';
  end if;

  for item in select * from jsonb_array_elements(coalesce(target_inspection->'items', '[]'::jsonb)) loop
    if upper(coalesce(item->>'grade', '')) not in ('', 'GOOD', 'AVERAGE', 'POOR', 'NA')
       or char_length(coalesce(item->>'note', '')) > 500 then
      raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_INSPECTION';
    end if;
    update public.exchange_inspection_items
    set grade = nullif(upper(item->>'grade'), ''), note = nullif(btrim(coalesce(item->>'note', '')), ''),
        updated_by = auth.uid(), updated_at = now()
    where exchange_case_id = case_row.id and code = item->>'code';
  end loop;

  if target_inspection ? 'photo_file_ids' then
    begin
      select coalesce(array_agg(value::uuid), '{}') into photo_ids
      from jsonb_array_elements_text(coalesce(target_inspection->'photo_file_ids', '[]'::jsonb));
    exception when others then
      raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_INSPECTION';
    end;
    if cardinality(photo_ids) > 24 then
      raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_INSPECTION';
    end if;
    foreach photo in array photo_ids loop
      perform app_private.require_exchange_file(case_row, photo);
    end loop;
  end if;

  begin
    update public.exchange_cases set
      condition_grade = coalesce(in_grade, condition_grade),
      inspection_note = case when target_inspection ? 'note' then in_note else inspection_note end,
      photo_file_ids = coalesce(photo_ids, photo_file_ids),
      odometer_km = coalesce(nullif(vehicle->>'odometer_km', '')::integer, odometer_km),
      fuel_type = coalesce(nullif(btrim(vehicle->>'fuel_type'), ''), fuel_type),
      transmission = coalesce(nullif(upper(btrim(vehicle->>'transmission')), ''), transmission),
      colour = coalesce(nullif(btrim(vehicle->>'colour'), ''), colour),
      owners_count = coalesce(nullif(vehicle->>'owners_count', '')::smallint, owners_count),
      rc_verified = case when checks ? 'rc_verified' then (checks->>'rc_verified')::boolean else rc_verified end,
      insurance_type = case when checks ? 'insurance_type' then nullif(upper(checks->>'insurance_type'), '') else insurance_type end,
      insurance_valid_until = case when checks ? 'insurance_valid_until' then nullif(checks->>'insurance_valid_until', '')::date else insurance_valid_until end,
      insurance_claims = case when checks ? 'insurance_claims' then (checks->>'insurance_claims')::boolean else insurance_claims end,
      hypothecated = case when checks ? 'hypothecated' then (checks->>'hypothecated')::boolean else hypothecated end,
      loan_bank = case when checks ? 'loan_bank' then nullif(btrim(checks->>'loan_bank'), '') else loan_bank end,
      loan_outstanding = case when checks ? 'loan_outstanding' then nullif(checks->>'loan_outstanding', '')::numeric else loan_outstanding end,
      challan_amount = case when checks ? 'challan_amount' then nullif(checks->>'challan_amount', '')::numeric else challan_amount end,
      status = 'INSPECTION_SCHEDULED',
      inspection_at = coalesce(inspection_at, now()),
      inspection_place = coalesce(inspection_place, 'SHOWROOM'),
      assigned_user_id = coalesce(assigned_user_id, auth.uid()),
      version = version + 1, updated_at = now()
    where id = case_row.id
    returning * into saved;
  exception when invalid_text_representation or check_violation or datetime_field_overflow or invalid_datetime_format then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_INSPECTION';
  end;
  if vehicle ? 'registration' or vehicle ? 'variant' or vehicle ? 'model_year' then
    update public.customer_vehicles set
      registration = coalesce(nullif(upper(btrim(vehicle->>'registration')), ''), registration),
      normalized_registration = coalesce(app_private.normalize_inventory_identifier(nullif(upper(btrim(vehicle->>'registration')), '')), normalized_registration),
      variant = coalesce(nullif(btrim(vehicle->>'variant'), ''), variant),
      model_year = coalesce(nullif(vehicle->>'model_year', '')::integer, model_year)
    where id = saved.vehicle_id;
  end if;

  if complete then
    select count(*) into missing from public.exchange_inspection_items
    where exchange_case_id = case_row.id and grade is null;
    if missing > 0 then
      raise exception using errcode = '23514', message = 'EXCHANGE_INSPECTION_INCOMPLETE',
        detail = missing || ' point(s) not graded';
    end if;
    if saved.condition_grade is null or saved.rc_verified is null or saved.hypothecated is null
       or saved.insurance_type is null or saved.odometer_km is null then
      raise exception using errcode = '23514', message = 'EXCHANGE_INSPECTION_INCOMPLETE',
        detail = 'Overall condition, odometer, RC check, insurance and loan must be answered';
    end if;
    if saved.hypothecated and (saved.loan_bank is null or saved.loan_outstanding is null) then
      raise exception using errcode = '23514', message = 'EXCHANGE_LOAN_DETAILS_REQUIRED';
    end if;
    update public.exchange_cases set inspected_at = now(), inspected_by = auth.uid() where id = case_row.id;
    perform app_private.log_exchange_event(case_row, 'inspected', case_row.status, 'INSPECTION_SCHEDULED',
      initcap(lower(saved.condition_grade)) || ' condition' || coalesce(' · ' || in_note, ''),
      jsonb_build_object('condition_grade', saved.condition_grade, 'hypothecated', saved.hypothecated));
    perform app_private.exchange_audit(case_row, 'inspected', jsonb_build_object('condition_grade', saved.condition_grade,
      'odometer_km', saved.odometer_km, 'hypothecated', saved.hypothecated));
    perform app_private.exchange_customer_step(case_row, 'INSPECTED', 'Old car inspected',
      case_row.case_number || ': inspected, ' || lower(saved.condition_grade) || ' condition. The price follows.', true);
  else
    perform app_private.log_exchange_event(case_row, 'inspection_saved', case_row.status, 'INSPECTION_SCHEDULED', null);
  end if;
  return app_private.exchange_case_result(case_row.id);
end;
$$;
revoke all on function public.save_exchange_inspection(uuid, bigint, jsonb) from public, anon;
grant execute on function public.save_exchange_inspection(uuid, bigint, jsonb) to authenticated;

-- ------------------------------------------------------------------ price and approval
create or replace function public.propose_exchange_price(
  target_case_id uuid,
  expected_version bigint,
  target_market_value numeric,
  target_refurbishment numeric,
  target_proposed_value numeric,
  target_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  lead boolean := app_private.is_exchange_lead(organization);
  case_row public.exchange_cases%rowtype;
  note text := nullif(btrim(coalesce(target_note, '')), '');
  approval_limit numeric;
  approval text;
begin
  if target_proposed_value is null or target_proposed_value not between 1 and 100000000
     or (target_market_value is not null and target_market_value not between 1 and 100000000)
     or (target_refurbishment is not null and target_refurbishment not between 0 and 100000000)
     or char_length(coalesce(note, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_PRICE';
  end if;
  case_row := app_private.lock_exchange_case(target_case_id, expected_version, organization);
  perform app_private.require_exchange_status(case_row, array['INSPECTION_SCHEDULED', 'EVALUATED']);
  if case_row.inspected_at is null then
    raise exception using errcode = '23514', message = 'EXCHANGE_NOT_INSPECTED';
  end if;
  if case_row.status = 'EVALUATED' and case_row.offer_approval = 'PENDING' and not lead then
    raise exception using errcode = '23514', message = 'EXCHANGE_AWAITING_APPROVAL';
  end if;
  select s.approval_limit into approval_limit from public.exchange_settings s where s.organization_id = organization;
  approval := case when lead then 'APPROVED'
                   when target_proposed_value > coalesce(approval_limit, 300000) then 'PENDING'
                   else 'NOT_NEEDED' end;
  update public.exchange_cases
  set status = 'EVALUATED', market_value = target_market_value, refurbishment_estimate = target_refurbishment,
      proposed_value = target_proposed_value, proposed_at = now(), proposed_by = auth.uid(),
      offer_approval = approval,
      approval_requested_at = case when approval = 'PENDING' then now() else approval_requested_at end,
      approved_by = case when approval = 'APPROVED' then auth.uid() else null end,
      approved_at = case when approval = 'APPROVED' then now() else null end,
      approval_note = case when approval = 'PENDING' then note else null end,
      version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_exchange_event(case_row, 'price_proposed', case_row.status, 'EVALUATED',
    app_private.exchange_rupees(target_proposed_value)
      || case when approval = 'PENDING' then ' · above ' || app_private.exchange_rupees(approval_limit) || ', sent for approval' else '' end
      || coalesce(' · ' || note, ''),
    jsonb_build_object('market_value', target_market_value, 'refurbishment', target_refurbishment,
      'proposed_value', target_proposed_value, 'approval', approval));
  perform app_private.exchange_audit(case_row, 'price_proposed', jsonb_build_object('market_value', target_market_value,
    'refurbishment', target_refurbishment, 'proposed_value', target_proposed_value, 'approval', approval));
  if approval = 'PENDING' then
    perform app_private.notify_exchange(case_row,
      array(select app_private.exchange_desk_users(organization, case_row.branch_id, true)),
      'approval_needed', 'Approve a price: ' || case_row.case_number,
      coalesce(app_private.exchange_vehicle_label(case_row), 'Old car') || ' · ' || app_private.exchange_rupees(target_proposed_value)
        || ' is above your limit of ' || app_private.exchange_rupees(approval_limit) || '.',
      'approval:' || (case_row.version + 1));
  end if;
  return app_private.exchange_case_result(case_row.id);
end;
$$;
revoke all on function public.propose_exchange_price(uuid, bigint, numeric, numeric, numeric, text) from public, anon;
grant execute on function public.propose_exchange_price(uuid, bigint, numeric, numeric, numeric, text) to authenticated;

create or replace function public.decide_exchange_approval(
  target_case_id uuid,
  expected_version bigint,
  target_decision text,
  target_value numeric default null,
  target_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  case_row public.exchange_cases%rowtype;
  decision text := upper(btrim(coalesce(target_decision, '')));
  note text := nullif(btrim(coalesce(target_note, '')), '');
begin
  if decision not in ('APPROVE', 'RETURN') or char_length(coalesce(note, '')) > 500
     or (target_value is not null and target_value not between 1 and 100000000)
     or (decision = 'RETURN' and note is null) then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_APPROVAL';
  end if;
  if not app_private.is_exchange_lead(organization) then
    raise exception using errcode = '42501', message = 'EXCHANGE_LEAD_REQUIRED';
  end if;
  case_row := app_private.lock_exchange_case(target_case_id, expected_version, organization, false);
  perform app_private.require_exchange_status(case_row, array['EVALUATED']);
  if case_row.offer_approval <> 'PENDING' then
    raise exception using errcode = '23514', message = 'EXCHANGE_NOT_AWAITING_APPROVAL';
  end if;
  update public.exchange_cases
  set offer_approval = case when decision = 'APPROVE' then 'APPROVED' else 'RETURNED' end,
      proposed_value = case when decision = 'APPROVE' then coalesce(target_value, proposed_value) else proposed_value end,
      approved_by = auth.uid(), approved_at = now(), approval_note = note,
      version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_exchange_event(case_row,
    case when decision = 'APPROVE' then 'approved' else 'approval_returned' end, 'EVALUATED', 'EVALUATED',
    case when decision = 'APPROVE' then app_private.exchange_rupees(coalesce(target_value, case_row.proposed_value)) || ' approved'
         else 'Sent back' end || coalesce(' · ' || note, ''),
    jsonb_build_object('value', coalesce(target_value, case_row.proposed_value)));
  perform app_private.exchange_audit(case_row, case when decision = 'APPROVE' then 'approved' else 'approval_returned' end,
    jsonb_build_object('proposed_value', case_row.proposed_value, 'approved_value', target_value, 'note', note));
  perform app_private.notify_exchange(case_row, array[case_row.assigned_user_id, case_row.proposed_by],
    case when decision = 'APPROVE' then 'approved' else 'approval_returned' end,
    case when decision = 'APPROVE' then 'Price approved: ' else 'Price sent back: ' end || case_row.case_number,
    case when decision = 'APPROVE' then app_private.exchange_rupees(coalesce(target_value, case_row.proposed_value)) || ' approved. Make the offer.'
         else coalesce(note, 'Look at the price again.') end,
    'approval_decided:' || (case_row.version + 1));
  return app_private.exchange_case_result(case_row.id);
end;
$$;
revoke all on function public.decide_exchange_approval(uuid, bigint, text, numeric, text) from public, anon;
grant execute on function public.decide_exchange_approval(uuid, bigint, text, numeric, text) to authenticated;

-- ------------------------------------------------------------------ offer and answer
-- From Ready to offer; again from Offered to revise or after it expired; from Accepted when the
-- re-check at pickup found the car changed (the customer answers again).
create or replace function public.make_exchange_offer(
  target_case_id uuid,
  expected_version bigint,
  target_value numeric default null,
  target_valid_until date default null,
  target_channel text default null,
  target_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  lead boolean := app_private.is_exchange_lead(organization);
  case_row public.exchange_cases%rowtype;
  settings public.exchange_settings%rowtype;
  offer numeric;
  valid_until date;
  channel text := nullif(upper(btrim(coalesce(target_channel, ''))), '');
  note text := nullif(btrim(coalesce(target_note, '')), '');
  today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  if (target_value is not null and target_value not between 1 and 100000000)
     or (channel is not null and channel not in ('CALL', 'WHATSAPP', 'SMS', 'EMAIL', 'IN_PERSON', 'OTHER'))
     or char_length(coalesce(note, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_OFFER';
  end if;
  case_row := app_private.lock_exchange_case(target_case_id, expected_version, organization);
  perform app_private.require_exchange_status(case_row, array['EVALUATED', 'OFFERED', 'ACCEPTED']);
  if case_row.offer_approval = 'PENDING' then
    raise exception using errcode = '23514', message = 'EXCHANGE_AWAITING_APPROVAL';
  end if;
  if case_row.offer_approval = 'RETURNED' then
    raise exception using errcode = '23514', message = 'EXCHANGE_PRICE_RETURNED';
  end if;
  if case_row.status = 'ACCEPTED' and note is null then
    raise exception using errcode = '22023', message = 'EXCHANGE_REASON_REQUIRED';
  end if;
  select * into settings from public.exchange_settings where organization_id = organization;
  offer := coalesce(target_value, case_row.proposed_value);
  if offer is null then
    raise exception using errcode = '23514', message = 'EXCHANGE_NOT_PRICED';
  end if;
  -- Above the price set (or approved) needs the Manager; so does anything above the limit unless approved.
  if not lead and (offer > case_row.proposed_value
                   or (offer > coalesce(settings.approval_limit, 300000) and case_row.offer_approval <> 'APPROVED')) then
    raise exception using errcode = '42501', message = 'EXCHANGE_OFFER_NEEDS_APPROVAL';
  end if;
  valid_until := coalesce(target_valid_until, today + coalesce(settings.offer_valid_days, 7));
  if valid_until < today or valid_until > today + 60 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_OFFER';
  end if;
  update public.exchange_cases
  set status = 'OFFERED', offered_value = offer, offered_at = now(), offer_valid_until = valid_until,
      offer_count = offer_count + 1,
      customer_informed_at = case when channel is not null then now() end, informed_channel = channel,
      accepted_value = case when case_row.status = 'ACCEPTED' then null else accepted_value end,
      decided_at = null, decided_by = null,
      version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_exchange_event(case_row,
    case when case_row.status = 'ACCEPTED' then 'offer_revised_after_recheck'
         when case_row.status = 'OFFERED' then 'offer_revised' else 'offered' end,
    case_row.status, 'OFFERED',
    app_private.exchange_rupees(offer) || ' till ' || to_char(valid_until, 'DD Mon')
      || coalesce(' · told by ' || lower(replace(channel, '_', ' ')), '') || coalesce(' · ' || note, ''),
    jsonb_build_object('value', offer, 'valid_until', valid_until, 'channel', channel));
  perform app_private.exchange_audit(case_row, 'offered', jsonb_build_object('value', offer, 'valid_until', valid_until,
    'previous_value', case_row.offered_value, 'channel', channel, 'note', note));
  perform app_private.exchange_customer_step(case_row, 'OFFERED', 'Exchange offer ready',
    case_row.case_number || ': ' || coalesce(app_private.exchange_vehicle_label(case_row), 'old car') || ' valued at '
      || app_private.exchange_rupees(offer) || ', valid till ' || to_char(valid_until, 'DD Mon') || '.', true);
  return app_private.exchange_case_result(case_row.id);
end;
$$;
revoke all on function public.make_exchange_offer(uuid, bigint, numeric, date, text, text) from public, anon;
grant execute on function public.make_exchange_offer(uuid, bigint, numeric, date, text, text) to authenticated;

-- The customer's answer, recorded by the desk or by Sales (who talks to the customer).
create or replace function public.answer_exchange_offer(
  target_case_id uuid,
  expected_version bigint,
  target_answer text,
  target_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.view');
  case_row public.exchange_cases%rowtype;
  answer text := upper(btrim(coalesce(target_answer, '')));
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
  desk boolean;
begin
  if answer not in ('ACCEPT', 'REJECT') or char_length(coalesce(reason, '')) > 500
     or (answer = 'REJECT' and reason is null) then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_ANSWER';
  end if;
  select * into case_row from public.exchange_cases
  where id = target_case_id and organization_id = organization and deleted_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'EXCHANGE_CASE_NOT_FOUND';
  end if;
  desk := app_private.has_permission(organization, 'exchange.manage')
          and app_private.can_access_branch(organization, case_row.branch_id)
          and (app_private.is_exchange_lead(organization) or case_row.assigned_user_id = auth.uid());
  if not desk and not (app_private.has_permission(organization, 'exchange.request')
                       and app_private.can_see_exchange_through_sales(case_row)) then
    raise exception using errcode = '42501', message = 'EXCHANGE_CASE_NOT_YOURS';
  end if;
  if expected_version is null or case_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'EXCHANGE_CASE_VERSION_CONFLICT';
  end if;
  perform app_private.require_exchange_status(case_row, array['OFFERED']);
  if answer = 'ACCEPT' and case_row.offer_valid_until < (now() at time zone 'Asia/Kolkata')::date then
    raise exception using errcode = '23514', message = 'EXCHANGE_OFFER_EXPIRED';
  end if;
  update public.exchange_cases
  set status = case when answer = 'ACCEPT' then 'ACCEPTED' else 'REJECTED' end,
      accepted_value = case when answer = 'ACCEPT' then offered_value end,
      decided_at = now(), decided_by = auth.uid(),
      rejection_reason = case when answer = 'REJECT' then reason end,
      closed_at = case when answer = 'REJECT' then now() end,
      closed_by = case when answer = 'REJECT' then auth.uid() end,
      next_followup_at = case when answer = 'REJECT' then null else next_followup_at end,
      version = version + 1, updated_at = now()
  where id = case_row.id;
  if answer = 'ACCEPT' and case_row.booking_id is not null then
    update public.bookings set exchange_required = true
    where id = case_row.booking_id and not coalesce(exchange_required, false);
  end if;
  perform app_private.log_exchange_event(case_row, case when answer = 'ACCEPT' then 'accepted' else 'rejected' end,
    'OFFERED', case when answer = 'ACCEPT' then 'ACCEPTED' else 'REJECTED' end,
    case when answer = 'ACCEPT' then app_private.exchange_rupees(case_row.offered_value) || ' agreed' else reason end,
    jsonb_build_object('value', case_row.offered_value, 'by', case when desk then 'desk' else 'sales' end));
  perform app_private.exchange_audit(case_row, case when answer = 'ACCEPT' then 'accepted' else 'rejected' end,
    jsonb_build_object('value', case_row.offered_value, 'reason', reason));
  perform app_private.exchange_customer_step(case_row, case when answer = 'ACCEPT' then 'ACCEPTED' else 'REJECTED' end,
    case when answer = 'ACCEPT' then 'Exchange offer accepted' else 'Exchange offer declined' end,
    case_row.case_number || ': ' || case when answer = 'ACCEPT'
      then app_private.exchange_rupees(case_row.offered_value) || ' agreed for the old car.'
      else 'the customer declined ' || app_private.exchange_rupees(case_row.offered_value) || ' (' || reason || ').' end,
    desk);
  if not desk then
    perform app_private.notify_exchange(case_row, array[case_row.assigned_user_id],
      case when answer = 'ACCEPT' then 'accepted' else 'rejected' end,
      case when answer = 'ACCEPT' then 'Offer accepted: ' else 'Offer declined: ' end || case_row.case_number,
      case when answer = 'ACCEPT' then 'Plan the pickup of the old car.' else reason end,
      'answered:' || (case_row.version + 1));
  end if;
  return app_private.exchange_case_result(case_row.id);
end;
$$;
revoke all on function public.answer_exchange_offer(uuid, bigint, text, text) from public, anon;
grant execute on function public.answer_exchange_offer(uuid, bigint, text, text) to authenticated;

-- ------------------------------------------------------------------ papers
-- target_items: [{id, state: RECEIVED | NOT_NEEDED | OPEN, file_id}] (item version is not checked;
-- the case version is).
create or replace function public.set_exchange_papers(target_case_id uuid, expected_version bigint, target_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  case_row public.exchange_cases%rowtype;
  item jsonb;
  paper public.exchange_paper_items%rowtype;
  state text;
  file uuid;
  received text[] := '{}';
  not_needed text[] := '{}';
  reopened text[] := '{}';
begin
  if target_items is null or jsonb_typeof(target_items) <> 'array' or jsonb_array_length(target_items) = 0
     or jsonb_array_length(target_items) > 30 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_PAPERS';
  end if;
  case_row := app_private.lock_exchange_case(target_case_id, expected_version, organization);
  perform app_private.require_exchange_status(case_row, array['OFFERED', 'ACCEPTED', 'PICKED_UP']);
  for item in select * from jsonb_array_elements(target_items) loop
    state := upper(coalesce(item->>'state', ''));
    if state not in ('RECEIVED', 'NOT_NEEDED', 'OPEN') then
      raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_PAPERS';
    end if;
    begin
      file := nullif(item->>'file_id', '')::uuid;
      select * into paper from public.exchange_paper_items
      where id = (item->>'id')::uuid and exchange_case_id = case_row.id for update;
    exception when others then
      raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_PAPERS';
    end;
    if paper.id is null then
      raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_PAPERS';
    end if;
    if state = 'NOT_NEEDED' and not paper.optional and not (paper.loan_only and not coalesce(case_row.hypothecated, false))
       and paper.code not in ('FORM_28', 'INSURANCE_COPY') then
      raise exception using errcode = '23514', message = 'EXCHANGE_PAPER_REQUIRED';
    end if;
    if file is not null then
      perform app_private.require_exchange_file(case_row, file);
    end if;
    update public.exchange_paper_items
    set received = state = 'RECEIVED', not_applicable = state = 'NOT_NEEDED',
        file_id = case when state = 'OPEN' then null else coalesce(file, file_id) end,
        received_at = case when state = 'RECEIVED' then coalesce(received_at, now()) end,
        received_by = case when state = 'RECEIVED' then coalesce(received_by, auth.uid()) end,
        version = version + 1, updated_at = now()
    where id = paper.id;
    case state
      when 'RECEIVED' then received := received || paper.label;
      when 'NOT_NEEDED' then not_needed := not_needed || paper.label;
      else reopened := reopened || paper.label;
    end case;
  end loop;
  update public.exchange_cases set version = version + 1, updated_at = now() where id = case_row.id;
  perform app_private.log_exchange_event(case_row, 'papers_updated', case_row.status, case_row.status,
    left(concat_ws(' · ',
      'Received: ' || nullif(array_to_string(received, ', '), ''),
      'Not needed: ' || nullif(array_to_string(not_needed, ', '), ''),
      'Back to missing: ' || nullif(array_to_string(reopened, ', '), '')), 1000));
  return app_private.exchange_case_result(case_row.id);
end;
$$;
revoke all on function public.set_exchange_papers(uuid, bigint, jsonb) from public, anon;
grant execute on function public.set_exchange_papers(uuid, bigint, jsonb) to authenticated;

-- ------------------------------------------------------------------ pickup
-- target_pickup: {picked_up_at, odometer_km, condition_same (must be true; otherwise lower the offer),
--   loan_payoff_amount, loan_payoff_bank, loan_payoff_at, note, request_id}
-- Posts the credit to the booking: agreed price less the loan the dealer pays off.
create or replace function public.complete_exchange_pickup(target_case_id uuid, expected_version bigint, target_pickup jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  case_row public.exchange_cases%rowtype;
  booking_row public.bookings%rowtype;
  picked_at timestamptz;
  odometer integer;
  payoff numeric := 0;
  payoff_bank text := nullif(btrim(coalesce(target_pickup->>'loan_payoff_bank', '')), '');
  payoff_at date;
  note text := nullif(btrim(coalesce(target_pickup->>'note', '')), '');
  request uuid;
  credit numeric;
  shortfall numeric;
  payment uuid;
  missing text[];
begin
  if target_pickup is null or jsonb_typeof(target_pickup) <> 'object' or char_length(coalesce(note, '')) > 2000
     or char_length(coalesce(payoff_bank, '')) > 120 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_PICKUP';
  end if;
  begin
    picked_at := coalesce(nullif(target_pickup->>'picked_up_at', '')::timestamptz, now());
    odometer := nullif(target_pickup->>'odometer_km', '')::integer;
    payoff := coalesce(nullif(target_pickup->>'loan_payoff_amount', '')::numeric, 0);
    payoff_at := nullif(target_pickup->>'loan_payoff_at', '')::date;
    request := coalesce(nullif(target_pickup->>'request_id', '')::uuid, gen_random_uuid());
  exception when others then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_PICKUP';
  end;
  if picked_at > now() + interval '10 minutes' or picked_at < now() - interval '30 days'
     or odometer is null or odometer not between 0 and 5000000 or payoff not between 0 and 100000000 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_PICKUP';
  end if;
  if not coalesce((target_pickup->>'condition_same')::boolean, false) then
    raise exception using errcode = '23514', message = 'EXCHANGE_RECHECK_FAILED';
  end if;
  case_row := app_private.lock_exchange_case(target_case_id, expected_version, organization);
  perform app_private.require_exchange_status(case_row, array['ACCEPTED']);
  if case_row.booking_id is null then
    raise exception using errcode = '23514', message = 'EXCHANGE_NEEDS_BOOKING';
  end if;
  select * into booking_row from public.bookings where id = case_row.booking_id for update;
  if booking_row.deleted_at is not null or booking_row.status = 'CANCELLED' then
    raise exception using errcode = '23514', message = 'EXCHANGE_BOOKING_NOT_ACTIVE';
  end if;
  if odometer < coalesce(case_row.odometer_km, 0) then
    raise exception using errcode = '22023', message = 'EXCHANGE_ODOMETER_BELOW_INSPECTION';
  end if;
  missing := app_private.exchange_papers_missing(case_row, 'PICKUP');
  if cardinality(missing) > 0 then
    raise exception using errcode = '23514', message = 'EXCHANGE_PAPERS_MISSING', detail = array_to_string(missing, ', ');
  end if;
  if coalesce(case_row.hypothecated, false) and (payoff <= 0 or payoff_bank is null) then
    raise exception using errcode = '23514', message = 'EXCHANGE_LOAN_PAYOFF_REQUIRED';
  end if;
  credit := greatest(case_row.accepted_value - payoff, 0);
  shortfall := greatest(payoff - case_row.accepted_value, 0);
  if credit > 0 then
    insert into public.booking_payments (organization_id, branch_id, booking_id, amount, payment_mode, reference,
      notes, received_at, received_by, request_id)
    values (case_row.organization_id, booking_row.branch_id, booking_row.id, credit, 'EXCHANGE', case_row.case_number,
      left('Old car taken in: ' || coalesce(app_private.exchange_vehicle_label(case_row), 'exchange')
        || case when payoff > 0 then ' · ' || app_private.exchange_rupees(case_row.accepted_value) || ' less loan payoff '
                                    || app_private.exchange_rupees(payoff) else '' end, 500),
      picked_at, auth.uid(), request)
    on conflict (organization_id, request_id) do nothing
    returning id into payment;
  end if;
  update public.exchange_cases
  set status = 'PICKED_UP', picked_up_at = picked_at, picked_up_by = auth.uid(), pickup_odometer_km = odometer,
      loan_payoff_amount = case when payoff > 0 then payoff end, loan_payoff_bank = payoff_bank, loan_payoff_at = payoff_at,
      credit_amount = credit, shortfall_amount = case when shortfall > 0 then shortfall end,
      credit_payment_id = payment, next_followup_at = null,
      version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_exchange_event(case_row, 'picked_up', 'ACCEPTED', 'PICKED_UP',
    'Taken in at ' || to_char(odometer, 'FM99,99,990') || ' km · ' || app_private.exchange_rupees(credit) || ' credited to '
      || booking_row.booking_number
      || case when payoff > 0 then ' · loan ' || app_private.exchange_rupees(payoff) || ' to ' || payoff_bank else '' end
      || case when shortfall > 0 then ' · customer owes ' || app_private.exchange_rupees(shortfall) else '' end
      || coalesce(' · ' || note, ''),
    jsonb_build_object('credit', credit, 'payoff', payoff, 'shortfall', shortfall, 'payment_id', payment));
  perform app_private.exchange_audit(case_row, 'picked_up', jsonb_build_object('credit', credit, 'payoff', payoff,
    'payoff_bank', payoff_bank, 'shortfall', shortfall, 'payment_id', payment, 'odometer_km', odometer));
  perform app_private.exchange_customer_step(case_row, 'PICKED_UP', 'Old car taken in',
    case_row.case_number || ': ' || app_private.exchange_rupees(credit) || ' credited to booking ' || booking_row.booking_number
      || case when shortfall > 0 then '. The loan is more than the price: ' || app_private.exchange_rupees(shortfall) || ' to collect.' else '.' end,
    true);
  perform app_private.notify_delivery(dc, array(select app_private.delivery_desk_users(dc.organization_id, dc.branch_id)),
    'exchange_in', 'Old car taken in: ' || booking_row.booking_number,
    'The exchange car is in and ' || app_private.exchange_rupees(credit) || ' is credited to the booking.',
    'exchange_in:' || case_row.id)
  from public.delivery_cases dc
  where dc.booking_id = booking_row.id and dc.deleted_at is null and dc.status in ('WAITING', 'PREPARING', 'READY');
  return app_private.exchange_case_result(case_row.id);
end;
$$;
revoke all on function public.complete_exchange_pickup(uuid, bigint, jsonb) from public, anon;
grant execute on function public.complete_exchange_pickup(uuid, bigint, jsonb) to authenticated;

-- ------------------------------------------------------------------ RC transfer
-- SUBMIT: papers filed at the RTO (every paper needed for the transfer received).
-- COMPLETE: the RC is in the dealer's name (date and the new RC uploaded); the car goes to the yard.
create or replace function public.record_exchange_rc_transfer(
  target_case_id uuid,
  expected_version bigint,
  target_action text,
  target_date date,
  target_office text default null,
  target_file_id uuid default null,
  target_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  case_row public.exchange_cases%rowtype;
  action text := upper(btrim(coalesce(target_action, '')));
  office text := nullif(btrim(coalesce(target_office, '')), '');
  note text := nullif(btrim(coalesce(target_note, '')), '');
  today date := (now() at time zone 'Asia/Kolkata')::date;
  missing text[];
begin
  if action not in ('SUBMIT', 'COMPLETE') or target_date is null or target_date > today or target_date < today - 365
     or char_length(coalesce(office, '')) > 120 or char_length(coalesce(note, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_TRANSFER';
  end if;
  case_row := app_private.lock_exchange_case(target_case_id, expected_version, organization);
  perform app_private.require_exchange_status(case_row, array['PICKED_UP']);
  if action = 'SUBMIT' then
    missing := app_private.exchange_papers_missing(case_row, 'TRANSFER');
    if cardinality(missing) > 0 then
      raise exception using errcode = '23514', message = 'EXCHANGE_PAPERS_MISSING', detail = array_to_string(missing, ', ');
    end if;
    if office is null then
      raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_TRANSFER';
    end if;
    update public.exchange_cases
    set rc_transfer_submitted_on = target_date, rc_transfer_office = office, version = version + 1, updated_at = now()
    where id = case_row.id;
    perform app_private.log_exchange_event(case_row, 'transfer_submitted', 'PICKED_UP', 'PICKED_UP',
      'Filed at ' || office || ' on ' || to_char(target_date, 'DD Mon') || coalesce(' · ' || note, ''));
    perform app_private.exchange_audit(case_row, 'transfer_submitted', jsonb_build_object('on', target_date, 'office', office));
  else
    if case_row.rc_transfer_submitted_on is null then
      raise exception using errcode = '23514', message = 'EXCHANGE_TRANSFER_NOT_FILED';
    end if;
    if target_date < case_row.rc_transfer_submitted_on then
      raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_TRANSFER';
    end if;
    perform app_private.require_exchange_file(case_row, target_file_id);
    update public.exchange_cases
    set status = 'COMPLETED', rc_transferred_on = target_date, new_rc_file_id = target_file_id,
        sent_to_yard_at = now(), completed_at = now(), next_followup_at = null,
        version = version + 1, updated_at = now()
    where id = case_row.id;
    perform app_private.log_exchange_event(case_row, 'completed', 'PICKED_UP', 'COMPLETED',
      'RC in the dealer''s name on ' || to_char(target_date, 'DD Mon') || '; sent to the used-car yard' || coalesce(' · ' || note, ''));
    perform app_private.exchange_audit(case_row, 'completed', jsonb_build_object('transferred_on', target_date, 'file_id', target_file_id));
    perform app_private.exchange_customer_step(case_row, 'COMPLETED', 'Old car ownership transferred',
      case_row.case_number || ': the old car''s RC is now in the dealer''s name.', true);
  end if;
  return app_private.exchange_case_result(case_row.id);
end;
$$;
revoke all on function public.record_exchange_rc_transfer(uuid, bigint, text, date, text, uuid, text) from public, anon;
grant execute on function public.record_exchange_rc_transfer(uuid, bigint, text, date, text, uuid, text) to authenticated;

-- ------------------------------------------------------------------ cancel
create or replace function public.close_exchange_case(target_case_id uuid, expected_version bigint, target_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  lead boolean := app_private.is_exchange_lead(organization);
  case_row public.exchange_cases%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
begin
  if reason is null or char_length(reason) > 500 then
    raise exception using errcode = '22023', message = 'EXCHANGE_REASON_REQUIRED';
  end if;
  case_row := app_private.lock_exchange_case(target_case_id, expected_version, organization);
  perform app_private.require_exchange_status(case_row,
    array['DRAFT', 'REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED', 'PICKED_UP']);
  if case_row.status = 'PICKED_UP' and not lead then
    raise exception using errcode = '42501', message = 'EXCHANGE_LEAD_REQUIRED';
  end if;
  -- The old car goes back: so does the credit on the booking.
  if case_row.credit_payment_id is not null then
    update public.booking_payments
    set deleted_at = now(), deleted_by = auth.uid(), deletion_reason = left('Exchange cancelled: ' || reason, 500)
    where id = case_row.credit_payment_id and deleted_at is null;
  end if;
  update public.exchange_cases
  set status = 'CANCELLED', close_reason = reason, closed_at = now(), closed_by = auth.uid(),
      next_followup_at = null, credit_payment_id = null, version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_exchange_event(case_row, 'cancelled', case_row.status, 'CANCELLED', reason,
    jsonb_build_object('credit_reversed', case_row.credit_payment_id is not null, 'credit', case_row.credit_amount));
  perform app_private.exchange_audit(case_row, 'cancelled', jsonb_build_object('reason', reason,
    'credit_reversed', case_row.credit_payment_id, 'from_status', case_row.status));
  perform app_private.exchange_customer_step(case_row, 'CANCELLED', 'Exchange cancelled',
    case_row.case_number || ': ' || reason
      || case when case_row.credit_payment_id is not null then '. The ' || app_private.exchange_rupees(case_row.credit_amount)
                                                               || ' credit is taken off the booking.' else '' end, true);
  return app_private.exchange_case_result(case_row.id);
end;
$$;
revoke all on function public.close_exchange_case(uuid, bigint, text) from public, anon;
grant execute on function public.close_exchange_case(uuid, bigint, text) to authenticated;

-- ------------------------------------------------------------------ settings
-- target_settings: {approval_limit, offer_valid_days, disabled_points: [code]}
create or replace function public.save_exchange_settings(expected_version bigint, target_settings jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  settings public.exchange_settings%rowtype;
  limit_value numeric;
  valid_days integer;
  disabled text[];
begin
  if not app_private.is_exchange_lead(organization) then
    raise exception using errcode = '42501', message = 'EXCHANGE_LEAD_REQUIRED';
  end if;
  begin
    limit_value := (target_settings->>'approval_limit')::numeric;
    valid_days := (target_settings->>'offer_valid_days')::integer;
    select coalesce(array_agg(value), '{}') into disabled
    from jsonb_array_elements_text(coalesce(target_settings->'disabled_points', '[]'::jsonb));
  exception when others then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_SETTINGS';
  end;
  if limit_value is null or limit_value not between 0 and 100000000 or valid_days is null or valid_days not between 1 and 60
     or cardinality(disabled) > 25 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_SETTINGS';
  end if;
  perform app_private.ensure_exchange_defaults(organization);
  select * into settings from public.exchange_settings where organization_id = organization for update;
  if expected_version is not null and settings.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'EXCHANGE_SETTINGS_VERSION_CONFLICT';
  end if;
  update public.exchange_settings
  set approval_limit = limit_value, offer_valid_days = valid_days, disabled_points = disabled,
      version = version + 1, updated_by = auth.uid(), updated_at = now()
  where organization_id = organization returning * into settings;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'exchange.settings_saved', 'exchange_settings', organization::text,
    jsonb_build_object('approval_limit', limit_value, 'offer_valid_days', valid_days, 'disabled_points', disabled));
  return jsonb_build_object('version', settings.version, 'approval_limit', settings.approval_limit,
    'offer_valid_days', settings.offer_valid_days, 'disabled_points', to_jsonb(settings.disabled_points));
end;
$$;
revoke all on function public.save_exchange_settings(bigint, jsonb) from public, anon;
grant execute on function public.save_exchange_settings(bigint, jsonb) to authenticated;

-- The old Sales request path is replaced by request_exchange_valuation and answer_exchange_offer.
revoke execute on function public.save_sales_exchange_request(uuid, uuid, bigint, uuid, text, text, text, text, integer, text, text, integer, numeric, text, text, uuid) from public, anon, authenticated;
