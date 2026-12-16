-- Delivery desk work (owner plan 2026-12-16). Every change goes through these functions:
-- delivery.manage, the case's branch, and -- for anyone below Delivery Manager -- the case must be
-- theirs. A stale version is refused with PT409. Each change is written to the case timeline and
-- audit_logs; the steps a customer cares about also reach the Customer 360 timeline and the
-- booking's Sales Consultant.
--
--   update_delivery_case_work     take / release / assign / note / follow-up / priority / promised date / reopen
--   assign_delivery_cases         bulk assign (Delivery Manager)
--   save_delivery_pdi             start, record points and technician, pass, reopen (Manager)
--   set_delivery_checklist        car preparation and documents: done / not needed / open
--   set_delivery_ready            Preparing <-> Ready (Ready only when every readiness line is green)
--   book_delivery_slot            a bay and time; moving it keeps history; no two bookings per bay
--   cancel_delivery_slot          frees the bay
--   mark_delivery_customer_informed  the customer was told the slot (by hand)
--   override_delivery_payment     Delivery Manager allows handover with a balance due, with a reason
--   complete_delivery_handover    the handover record; gates re-checked; gate pass; car and booking Delivered
--   close_delivery_case           cancelled, always with a reason
--   save_delivery_bay, save_delivery_settings (Delivery Manager)
-- The old generic delivery RPCs (checklist by status, PDI without scope checks) are retired.

-- ------------------------------------------------------------------ shared
create or replace function app_private.lock_delivery_case(
  target_case_id uuid, expected_version bigint, organization uuid, require_owner boolean default true
)
returns public.delivery_cases
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.delivery_cases%rowtype;
begin
  select * into case_row from public.delivery_cases
  where id = target_case_id and organization_id = organization and deleted_at is null for update;
  if not found or not app_private.can_access_branch(organization, case_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'DELIVERY_CASE_NOT_FOUND';
  end if;
  if expected_version is not null and case_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'DELIVERY_CASE_VERSION_CONFLICT';
  end if;
  if require_owner and not app_private.is_delivery_lead(organization)
     and case_row.assigned_user_id is distinct from auth.uid() then
    raise exception using errcode = '42501', message = 'DELIVERY_CASE_NOT_YOURS';
  end if;
  return case_row;
end;
$$;
revoke all on function app_private.lock_delivery_case(uuid, bigint, uuid, boolean) from public, anon, authenticated;

create or replace function app_private.require_delivery_case_open(case_row public.delivery_cases)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if case_row.status = 'CANCELLED' then
    raise exception using errcode = '23514', message = 'DELIVERY_CASE_CLOSED';
  end if;
  if case_row.status = 'DELIVERED' then
    raise exception using errcode = '23514', message = 'DELIVERY_CASE_DELIVERED';
  end if;
end;
$$;

create or replace function app_private.delivery_audit(case_row public.delivery_cases, target_action text, target_metadata jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (case_row.organization_id, auth.uid(), 'delivery_case.' || target_action, 'delivery_case',
    case_row.id::text, case_row.branch_id, coalesce(target_metadata, '{}'::jsonb));
$$;
revoke all on function app_private.delivery_audit(public.delivery_cases, text, jsonb) from public, anon, authenticated;

-- A step the customer's history should show, plus a note to the booking's Sales Consultant.
create or replace function app_private.delivery_customer_step(
  case_row public.delivery_cases, target_stage text, target_title text, target_body text, notify_consultant boolean
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  booking_row public.bookings%rowtype;
begin
  select * into booking_row from public.bookings where id = case_row.booking_id;
  insert into public.activities (organization_id, customer_id, lead_id, activity_type, actor_id, metadata)
  values (case_row.organization_id, case_row.customer_id, booking_row.lead_id, 'DELIVERY_' || target_stage,
    auth.uid(), jsonb_build_object('delivery_case_id', case_row.id, 'booking_id', booking_row.id,
      'booking_number', booking_row.booking_number, 'title', target_title, 'detail', target_body));
  if notify_consultant and booking_row.assigned_user_id is not null then
    insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type,
      resource_id, dedupe_key)
    select case_row.organization_id, booking_row.assigned_user_id, 'delivery.' || lower(target_stage), target_title,
      target_body, case when booking_row.lead_id is not null then 'lead' end, booking_row.lead_id,
      'delivery:' || case_row.id || ':' || lower(target_stage) || ':' || case_row.version
    from public.profiles profile_row
    where profile_row.id = booking_row.assigned_user_id and profile_row.active and profile_row.deleted_at is null
      and profile_row.id is distinct from auth.uid()
    on conflict do nothing;
  end if;
end;
$$;
revoke all on function app_private.delivery_customer_step(public.delivery_cases, text, text, text, boolean) from public, anon, authenticated;

create or replace function app_private.delivery_case_result(target_case_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('id', id, 'status', status, 'version', version, 'assigned_user_id', assigned_user_id,
    'gate_pass_number', gate_pass_number)
  from public.delivery_cases where id = target_case_id;
$$;
revoke all on function app_private.delivery_case_result(uuid) from public, anon, authenticated;

create or replace function app_private.delivery_booking_number(case_row public.delivery_cases)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select booking_number from public.bookings where id = case_row.booking_id;
$$;
revoke all on function app_private.delivery_booking_number(public.delivery_cases) from public, anon, authenticated;

-- A file the caller attaches to the case must have been uploaded for this case.
create or replace function app_private.require_delivery_file(case_row public.delivery_cases, target_file_id uuid)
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
      and file_row.resource_type = 'delivery_case' and file_row.resource_id = case_row.id
      and file_row.deleted_at is null) then
    raise exception using errcode = '22023', message = 'DELIVERY_FILE_INVALID';
  end if;
end;
$$;
revoke all on function app_private.require_delivery_file(public.delivery_cases, uuid) from public, anon, authenticated;

-- The first readiness line that is not green, as the error the caller sees. Null when ready.
create or replace function app_private.delivery_gate_error(readiness jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select case (select line->>'key' from jsonb_array_elements(readiness->'lines') with ordinality as l(line, n)
               where not (line->>'ok')::boolean order by n limit 1)
    when 'CAR' then 'DELIVERY_CAR_NOT_ALLOCATED'
    when 'FINANCE' then 'DELIVERY_NEEDS_FINANCE'
    when 'INSURANCE' then 'DELIVERY_NEEDS_INSURANCE'
    when 'REGISTRATION' then 'DELIVERY_NEEDS_REGISTRATION'
    when 'PAYMENT' then 'DELIVERY_NEEDS_PAYMENT'
    when 'ACCESSORIES' then 'DELIVERY_ACCESSORIES_PENDING'
    when 'PDI' then 'DELIVERY_PDI_NOT_PASSED'
    when 'PREPARATION' then 'DELIVERY_PREPARATION_INCOMPLETE'
    when 'DOCUMENTS' then 'DELIVERY_DOCUMENTS_INCOMPLETE'
  end;
$$;

-- ------------------------------------------------------------------ work on the case
create or replace function public.update_delivery_case_work(
  target_case_id uuid,
  expected_version bigint,
  target_action text,
  target_note text default null,
  target_assignee uuid default null,
  target_followup_at timestamptz default null,
  target_priority text default null,
  target_promised_date date default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  lead boolean := app_private.is_delivery_lead(organization);
  case_row public.delivery_cases%rowtype;
  note text := nullif(btrim(coalesce(target_note, '')), '');
  event_name text;
  assignee_name text;
  booking_row public.bookings%rowtype;
begin
  if target_action not in ('TAKE', 'RELEASE', 'ASSIGN', 'NOTE', 'FOLLOWUP', 'PRIORITY', 'PROMISED', 'REOPEN')
     or char_length(coalesce(note, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_ACTION';
  end if;
  case_row := app_private.lock_delivery_case(target_case_id, expected_version, organization,
    target_action in ('NOTE', 'FOLLOWUP', 'PRIORITY', 'PROMISED'));

  if target_action = 'TAKE' then
    perform app_private.require_delivery_case_open(case_row);
    if case_row.assigned_user_id is not null and case_row.assigned_user_id <> auth.uid() then
      raise exception using errcode = 'PT409', message = 'DELIVERY_CASE_ALREADY_TAKEN';
    end if;
    update public.delivery_cases set assigned_user_id = auth.uid(), claimed_at = now(),
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'taken';
  elsif target_action = 'RELEASE' then
    if case_row.assigned_user_id is distinct from auth.uid() and not lead then
      raise exception using errcode = '42501', message = 'DELIVERY_CASE_NOT_YOURS';
    end if;
    perform app_private.require_delivery_case_open(case_row);
    update public.delivery_cases set assigned_user_id = null, claimed_at = null,
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'released';
  elsif target_action = 'ASSIGN' then
    if not lead then
      raise exception using errcode = '42501', message = 'DELIVERY_LEAD_REQUIRED';
    end if;
    perform app_private.require_delivery_case_open(case_row);
    if target_assignee is null or not exists (
      select 1 from app_private.delivery_desk_users(organization, case_row.branch_id) person where person = target_assignee) then
      raise exception using errcode = '22023', message = 'DELIVERY_ASSIGNEE_INVALID';
    end if;
    update public.delivery_cases set assigned_user_id = target_assignee, claimed_at = now(),
      version = version + 1, updated_at = now() where id = case_row.id;
    select full_name into assignee_name from public.profiles where id = target_assignee;
    note := coalesce(note || ' · ', '') || 'to ' || assignee_name;
    event_name := 'assigned';
    perform app_private.notify_delivery(case_row, array[target_assignee], 'assigned', 'Delivery assigned to you',
      'DLV-' || app_private.delivery_booking_number(case_row)
        || ' is now yours' || coalesce(': ' || nullif(btrim(target_note), ''), '.'),
      'assigned:' || (case_row.version + 1));
  elsif target_action = 'FOLLOWUP' then
    if case_row.status = 'CANCELLED' then
      raise exception using errcode = '23514', message = 'DELIVERY_CASE_CLOSED';
    end if;
    if target_followup_at is not null and (target_followup_at < now() - interval '1 day' or target_followup_at > now() + interval '180 days') then
      raise exception using errcode = '22023', message = 'INVALID_DELIVERY_FOLLOWUP';
    end if;
    update public.delivery_cases set next_followup_at = target_followup_at, followup_note = note,
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := case when target_followup_at is null then 'followup_cleared' else 'followup_set' end;
  elsif target_action = 'PRIORITY' then
    if target_priority is null or target_priority not in ('LOW', 'NORMAL', 'HIGH', 'URGENT') then
      raise exception using errcode = '22023', message = 'INVALID_DELIVERY_ACTION';
    end if;
    update public.delivery_cases set priority = target_priority, version = version + 1, updated_at = now()
    where id = case_row.id;
    event_name := 'priority';
    note := coalesce(note || ' · ', '') || initcap(lower(target_priority));
  elsif target_action = 'PROMISED' then
    perform app_private.require_delivery_case_open(case_row);
    if target_promised_date is null or target_promised_date < current_date - 1 or target_promised_date > current_date + 365 then
      raise exception using errcode = '22023', message = 'INVALID_DELIVERY_PROMISED_DATE';
    end if;
    if note is null then
      raise exception using errcode = '22023', message = 'DELIVERY_REASON_REQUIRED';
    end if;
    -- The booking carries the date the customer was promised; the case follows it (trigger).
    select * into booking_row from public.bookings where id = case_row.booking_id for update;
    update public.bookings set expected_delivery_date = target_promised_date, version = version + 1, updated_at = now()
    where id = booking_row.id;
    update public.delivery_cases set promised_date = target_promised_date, version = version + 1, updated_at = now()
    where id = case_row.id;
    event_name := 'promised_changed';
    note := to_char(case_row.promised_date, 'DD Mon') || ' -> ' || to_char(target_promised_date, 'DD Mon') || ' · ' || note;
    perform app_private.delivery_customer_step(case_row, 'DATE_CHANGED', 'Delivery date changed',
      'Delivery for ' || booking_row.booking_number || ' is now promised for ' || to_char(target_promised_date, 'DD Mon YYYY') || '.', true);
  elsif target_action = 'REOPEN' then
    if not lead then
      raise exception using errcode = '42501', message = 'DELIVERY_LEAD_REQUIRED';
    end if;
    if case_row.status <> 'CANCELLED' then
      raise exception using errcode = '23514', message = 'DELIVERY_CASE_NOT_CLOSED';
    end if;
    if note is null then
      raise exception using errcode = '22023', message = 'DELIVERY_REASON_REQUIRED';
    end if;
    if exists (select 1 from public.bookings where id = case_row.booking_id and (status = 'CANCELLED' or deleted_at is not null)) then
      raise exception using errcode = '23514', message = 'DELIVERY_BOOKING_CANCELLED';
    end if;
    update public.delivery_cases
    set status = case when app_private.insurance_booking_car(booking_id) is null then 'WAITING' else 'PREPARING' end,
      close_reason = null, closed_at = null, closed_by = null, version = version + 1, updated_at = now()
    where id = case_row.id;
    perform app_private.ensure_delivery_checklist(case_row.id);
    event_name := 'reopened';
  else
    if note is null then
      raise exception using errcode = '22023', message = 'DELIVERY_NOTE_REQUIRED';
    end if;
    update public.delivery_cases set version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'note';
  end if;

  perform app_private.log_delivery_event(case_row, event_name, case_row.status,
    (select status from public.delivery_cases where id = case_row.id), note,
    jsonb_build_object('followup_at', target_followup_at, 'assignee', target_assignee, 'promised_date', target_promised_date));
  perform app_private.delivery_audit(case_row, event_name, jsonb_build_object('note', note,
    'assignee', target_assignee, 'followup_at', target_followup_at, 'priority', target_priority,
    'promised_date', target_promised_date));
  return app_private.delivery_case_result(case_row.id);
end;
$$;
revoke all on function public.update_delivery_case_work(uuid, bigint, text, text, uuid, timestamptz, text, date) from public, anon;
grant execute on function public.update_delivery_case_work(uuid, bigint, text, text, uuid, timestamptz, text, date) to authenticated;

create or replace function public.assign_delivery_cases(target_case_ids uuid[], target_assignee uuid, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  target uuid;
  case_row public.delivery_cases%rowtype;
  assigned integer := 0;
  skipped integer := 0;
begin
  if not app_private.is_delivery_lead(organization) then
    raise exception using errcode = '42501', message = 'DELIVERY_LEAD_REQUIRED';
  end if;
  if target_case_ids is null or cardinality(target_case_ids) = 0 or cardinality(target_case_ids) > 100 then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_ACTION';
  end if;
  foreach target in array target_case_ids loop
    select * into case_row from public.delivery_cases
    where id = target and organization_id = organization and deleted_at is null for update;
    if not found or not app_private.can_access_branch(organization, case_row.branch_id)
       or case_row.status in ('CANCELLED', 'DELIVERED')
       or not exists (select 1 from app_private.delivery_desk_users(organization, case_row.branch_id) person
                      where person = target_assignee) then
      skipped := skipped + 1;
      continue;
    end if;
    perform public.update_delivery_case_work(case_row.id, case_row.version, 'ASSIGN', target_note, target_assignee);
    assigned := assigned + 1;
  end loop;
  return jsonb_build_object('assigned', assigned, 'skipped', skipped);
end;
$$;
revoke all on function public.assign_delivery_cases(uuid[], uuid, text) from public, anon;
grant execute on function public.assign_delivery_cases(uuid[], uuid, text) to authenticated;

-- ------------------------------------------------------------------ PDI
-- START creates the standard inspection; SAVE records points ({id, status, defect_notes}) and the
-- technician; PASS certifies it (every point checked, no open defect, technician named); REOPEN
-- (Delivery Manager) puts a passed PDI back in progress.
create or replace function public.save_delivery_pdi(
  target_case_id uuid,
  expected_version bigint,
  target_action text,
  target_items jsonb default '[]'::jsonb,
  target_technician text default null,
  target_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  case_row public.delivery_cases%rowtype;
  inspection public.pdi_inspections%rowtype;
  item_input jsonb;
  item_status text;
  item_notes text;
  failed integer;
  pending integer;
  technician text := nullif(btrim(coalesce(target_technician, '')), '');
  notes text := nullif(btrim(coalesce(target_notes, '')), '');
begin
  if target_action not in ('START', 'SAVE', 'PASS', 'REOPEN')
     or target_items is null or jsonb_typeof(target_items) <> 'array' or jsonb_array_length(target_items) > 100
     or char_length(coalesce(technician, '')) > 120 or char_length(coalesce(notes, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_PDI';
  end if;
  case_row := app_private.lock_delivery_case(target_case_id, expected_version, organization, true);
  perform app_private.require_delivery_case_open(case_row);
  if case_row.status = 'WAITING' then
    raise exception using errcode = '23514', message = 'DELIVERY_CAR_NOT_ALLOCATED';
  end if;
  perform app_private.ensure_delivery_pdi(case_row.id);
  select * into inspection from public.pdi_inspections
  where organization_id = organization and delivery_id = case_row.id for update;

  if target_action = 'REOPEN' then
    if not app_private.is_delivery_lead(organization) then
      raise exception using errcode = '42501', message = 'DELIVERY_LEAD_REQUIRED';
    end if;
    if inspection.status <> 'PASSED' then
      raise exception using errcode = '23514', message = 'DELIVERY_PDI_NOT_PASSED';
    end if;
    update public.pdi_inspections set status = 'IN_PROGRESS', completed_at = null, completed_by = null, updated_at = now()
    where id = inspection.id;
  elsif target_action in ('SAVE', 'PASS') then
    if inspection.status = 'PASSED' then
      raise exception using errcode = '23514', message = 'PDI_ALREADY_CERTIFIED';
    end if;
    for item_input in select * from jsonb_array_elements(target_items) loop
      item_status := upper(btrim(coalesce(item_input->>'status', '')));
      item_notes := nullif(btrim(coalesce(item_input->>'defect_notes', '')), '');
      if item_status not in ('PENDING', 'PASSED', 'FAILED', 'RECTIFIED', 'NOT_APPLICABLE')
         or char_length(coalesce(item_notes, '')) > 1000
         or (item_status in ('FAILED', 'RECTIFIED') and item_notes is null) then
        raise exception using errcode = '22023', message = case when item_status in ('FAILED', 'RECTIFIED')
          and item_notes is null then 'PDI_DEFECT_NOTE_REQUIRED' else 'INVALID_DELIVERY_PDI' end;
      end if;
      update public.pdi_checklist_items
      set status = item_status, defect_notes = item_notes,
          inspected_at = case when item_status = 'PENDING' then null else coalesce(inspected_at, now()) end,
          updated_at = now()
      where id = (item_input->>'id')::uuid and inspection_id = inspection.id;
      if not found then
        raise exception using errcode = 'P0002', message = 'PDI_ITEM_NOT_FOUND';
      end if;
    end loop;
    select count(*) filter (where status = 'FAILED'), count(*) filter (where status = 'PENDING')
      into failed, pending
    from public.pdi_checklist_items where inspection_id = inspection.id;
    if target_action = 'PASS' then
      if pending > 0 then
        raise exception using errcode = '23514', message = 'PDI_CHECKLIST_INCOMPLETE';
      end if;
      if failed > 0 then
        raise exception using errcode = '23514', message = 'PDI_UNRESOLVED_DEFECTS_REMAIN';
      end if;
      if coalesce(technician, inspection.technician_name) is null then
        raise exception using errcode = '22023', message = 'PDI_TECHNICIAN_REQUIRED';
      end if;
    end if;
    update public.pdi_inspections
    set status = case when target_action = 'PASS' then 'PASSED' when failed > 0 then 'DEFECTS_FOUND' else 'IN_PROGRESS' end,
        technician_name = coalesce(technician, technician_name),
        overall_notes = coalesce(notes, overall_notes),
        completed_at = case when target_action = 'PASS' then now() end,
        completed_by = case when target_action = 'PASS' then auth.uid() end,
        inspector_id = coalesce(inspector_id, auth.uid()),
        updated_at = now()
    where id = inspection.id;
  end if;

  update public.delivery_cases set version = version + 1, updated_at = now() where id = case_row.id;
  perform app_private.log_delivery_event(case_row,
    case target_action when 'START' then 'pdi_started' when 'PASS' then 'pdi_passed'
                       when 'REOPEN' then 'pdi_reopened' else 'pdi_saved' end,
    case_row.status, case_row.status,
    case when target_action = 'PASS' then 'Checked by ' || coalesce(technician, inspection.technician_name)
         when target_action = 'SAVE' and failed > 0 then failed || ' defect' || case when failed > 1 then 's' else '' end || ' open'
         else notes end);
  perform app_private.delivery_audit(case_row, 'pdi_' || lower(target_action),
    jsonb_build_object('inspection_id', inspection.id, 'technician', technician, 'failed', failed));
  return app_private.delivery_case_result(case_row.id);
end;
$$;
revoke all on function public.save_delivery_pdi(uuid, bigint, text, jsonb, text, text) from public, anon;
grant execute on function public.save_delivery_pdi(uuid, bigint, text, jsonb, text, text) to authenticated;

-- ------------------------------------------------------------------ preparation and documents
-- target_items: [{id, state: DONE | NOT_NEEDED | OPEN}]. Only optional items can be "not needed".
-- Opening an item on a Ready case puts it back to Preparing.
create or replace function public.set_delivery_checklist(target_case_id uuid, expected_version bigint, target_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  case_row public.delivery_cases%rowtype;
  item_input jsonb;
  item_row public.delivery_checklist_items%rowtype;
  state text;
  done_count integer := 0;
  opened integer := 0;
begin
  if target_items is null or jsonb_typeof(target_items) <> 'array' or jsonb_array_length(target_items) not between 1 and 60 then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_CHECKLIST_UPDATE';
  end if;
  case_row := app_private.lock_delivery_case(target_case_id, expected_version, organization, true);
  perform app_private.require_delivery_case_open(case_row);
  for item_input in select * from jsonb_array_elements(target_items) loop
    state := upper(btrim(coalesce(item_input->>'state', '')));
    if state not in ('DONE', 'NOT_NEEDED', 'OPEN') then
      raise exception using errcode = '22023', message = 'INVALID_DELIVERY_CHECKLIST_UPDATE';
    end if;
    select * into item_row from public.delivery_checklist_items
    where id = (item_input->>'id')::uuid and delivery_id = case_row.id and retired_at is null for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'DELIVERY_CHECKLIST_ITEM_NOT_FOUND';
    end if;
    if state = 'NOT_NEEDED' and not item_row.optional then
      raise exception using errcode = '23514', message = 'DELIVERY_CHECKLIST_ITEM_REQUIRED';
    end if;
    if (state = 'DONE' and item_row.completed and not item_row.not_applicable)
       or (state = 'NOT_NEEDED' and item_row.not_applicable)
       or (state = 'OPEN' and not item_row.completed and not item_row.not_applicable) then
      continue;
    end if;
    update public.delivery_checklist_items
    set completed = state = 'DONE', not_applicable = state = 'NOT_NEEDED',
        completed_by = case when state = 'OPEN' then null else auth.uid() end,
        completed_at = case when state = 'OPEN' then null else now() end,
        version = version + 1, updated_at = now()
    where id = item_row.id;
    if state = 'OPEN' then opened := opened + 1; else done_count := done_count + 1; end if;
  end loop;
  update public.delivery_cases
  set status = case when status = 'READY' and opened > 0 then 'PREPARING' else status end,
      ready_at = case when status = 'READY' and opened > 0 then null else ready_at end,
      version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_delivery_event(case_row, 'checklist', case_row.status,
    (select status from public.delivery_cases where id = case_row.id),
    concat_ws(' · ', case when done_count > 0 then done_count || ' ticked' end,
                     case when opened > 0 then opened || ' reopened' end));
  return app_private.delivery_case_result(case_row.id);
end;
$$;
revoke all on function public.set_delivery_checklist(uuid, bigint, jsonb) from public, anon;
grant execute on function public.set_delivery_checklist(uuid, bigint, jsonb) to authenticated;

-- ------------------------------------------------------------------ ready
create or replace function public.set_delivery_ready(target_case_id uuid, expected_version bigint, target_ready boolean, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  case_row public.delivery_cases%rowtype;
  readiness jsonb;
  gate text;
  note text := nullif(btrim(coalesce(target_note, '')), '');
begin
  if target_ready is null or char_length(coalesce(note, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_ACTION';
  end if;
  case_row := app_private.lock_delivery_case(target_case_id, expected_version, organization, true);
  perform app_private.require_delivery_case_open(case_row);
  if target_ready then
    if case_row.status = 'READY' then
      return app_private.delivery_case_result(case_row.id);
    end if;
    readiness := app_private.delivery_readiness(case_row);
    gate := app_private.delivery_gate_error(readiness);
    if gate is not null then
      raise exception using errcode = '23514', message = gate;
    end if;
    update public.delivery_cases set status = 'READY', ready_at = now(), version = version + 1, updated_at = now()
    where id = case_row.id;
    perform app_private.log_delivery_event(case_row, 'ready', case_row.status, 'READY', note);
    perform app_private.delivery_customer_step(case_row, 'READY', 'Car ready for delivery',
      'Booking ' || app_private.delivery_booking_number(case_row) || ' is ready to hand over.'
        || case when exists (select 1 from public.delivery_slots where delivery_case_id = case_row.id and status = 'BOOKED')
                then '' else ' Book a delivery slot with the customer.' end, true);
  else
    if case_row.status <> 'READY' then
      raise exception using errcode = '23514', message = 'DELIVERY_NOT_READY';
    end if;
    if note is null then
      raise exception using errcode = '22023', message = 'DELIVERY_REASON_REQUIRED';
    end if;
    update public.delivery_cases set status = 'PREPARING', ready_at = null, version = version + 1, updated_at = now()
    where id = case_row.id;
    perform app_private.log_delivery_event(case_row, 'not_ready', 'READY', 'PREPARING', note);
  end if;
  perform app_private.delivery_audit(case_row, case when target_ready then 'ready' else 'not_ready' end, jsonb_build_object('note', note));
  return app_private.delivery_case_result(case_row.id);
end;
$$;
revoke all on function public.set_delivery_ready(uuid, bigint, boolean, text) from public, anon;
grant execute on function public.set_delivery_ready(uuid, bigint, boolean, text) to authenticated;

-- ------------------------------------------------------------------ slots
create or replace function public.book_delivery_slot(
  target_case_id uuid, expected_version bigint, target_bay_id uuid, target_starts_at timestamptz,
  target_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  case_row public.delivery_cases%rowtype;
  settings public.delivery_settings%rowtype;
  bay public.delivery_bays%rowtype;
  previous public.delivery_slots%rowtype;
  zone text;
  local_start timestamp;
  ends timestamptz;
  slot_note text := nullif(btrim(coalesce(target_note, '')), '');
  bay_name text;
begin
  if target_bay_id is null or target_starts_at is null or char_length(coalesce(slot_note, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_SLOT';
  end if;
  case_row := app_private.lock_delivery_case(target_case_id, expected_version, organization, true);
  perform app_private.require_delivery_case_open(case_row);
  perform app_private.ensure_delivery_defaults(organization);
  select * into settings from public.delivery_settings where organization_id = organization;
  select * into bay from public.delivery_bays
  where id = target_bay_id and organization_id = organization and branch_id = case_row.branch_id
    and deleted_at is null and active;
  if not found then
    raise exception using errcode = '22023', message = 'DELIVERY_BAY_INVALID';
  end if;
  select coalesce(nullif(timezone, ''), 'Asia/Kolkata') into zone from public.branches where id = case_row.branch_id;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = zone) then
    zone := 'Asia/Kolkata';
  end if;
  local_start := target_starts_at at time zone zone;
  ends := target_starts_at + make_interval(mins => settings.slot_minutes);
  if target_starts_at < now() - interval '5 minutes' then
    raise exception using errcode = '22023', message = 'DELIVERY_SLOT_IN_PAST';
  end if;
  if local_start::date > (now() at time zone zone)::date + settings.days_ahead then
    raise exception using errcode = '22023', message = 'DELIVERY_SLOT_TOO_FAR';
  end if;
  if local_start::time < settings.day_start or (ends at time zone zone)::time > settings.day_end
     or (ends at time zone zone)::date <> local_start::date then
    raise exception using errcode = '22023', message = 'DELIVERY_SLOT_OUTSIDE_HOURS';
  end if;

  select * into previous from public.delivery_slots where delivery_case_id = case_row.id and status = 'BOOKED' for update;
  if found then
    update public.delivery_slots set status = 'MOVED', closed_at = now(), closed_by = auth.uid(),
      close_reason = coalesce(slot_note, 'Moved') where id = previous.id;
  end if;
  begin
    insert into public.delivery_slots (organization_id, branch_id, delivery_case_id, bay_id, starts_at, ends_at, note, created_by)
    values (organization, case_row.branch_id, case_row.id, bay.id, target_starts_at, ends, slot_note, auth.uid());
  exception when exclusion_violation then
    raise exception using errcode = 'PT409', message = 'DELIVERY_SLOT_TAKEN';
  end;
  update public.delivery_cases
  set scheduled_at = target_starts_at,
      reschedule_count = reschedule_count + case when previous.id is not null then 1 else 0 end,
      version = version + 1, updated_at = now()
  where id = case_row.id;
  bay_name := bay.name;
  perform app_private.log_delivery_event(case_row, case when previous.id is null then 'slot_booked' else 'slot_moved' end,
    case_row.status, case_row.status,
    to_char(local_start, 'DD Mon HH24:MI') || ' · ' || bay_name || coalesce(' · ' || slot_note, ''),
    jsonb_build_object('bay_id', bay.id, 'starts_at', target_starts_at, 'previous_starts_at', previous.starts_at));
  perform app_private.delivery_customer_step(case_row, case when previous.id is null then 'SLOT_BOOKED' else 'SLOT_MOVED' end,
    case when previous.id is null then 'Delivery slot booked' else 'Delivery slot changed' end,
    'Delivery of ' || app_private.delivery_booking_number(case_row) || ' on ' || to_char(local_start, 'DD Mon, HH12:MI AM')
      || ' at ' || bay_name || '.', true);
  perform app_private.delivery_audit(case_row, case when previous.id is null then 'slot_booked' else 'slot_moved' end,
    jsonb_build_object('bay_id', bay.id, 'starts_at', target_starts_at));
  return app_private.delivery_case_result(case_row.id);
end;
$$;
revoke all on function public.book_delivery_slot(uuid, bigint, uuid, timestamptz, text) from public, anon;
grant execute on function public.book_delivery_slot(uuid, bigint, uuid, timestamptz, text) to authenticated;

create or replace function public.cancel_delivery_slot(target_case_id uuid, expected_version bigint, target_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  case_row public.delivery_cases%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
  slot public.delivery_slots%rowtype;
begin
  if reason is null or char_length(reason) not between 3 and 300 then
    raise exception using errcode = '22023', message = 'DELIVERY_REASON_REQUIRED';
  end if;
  case_row := app_private.lock_delivery_case(target_case_id, expected_version, organization, true);
  perform app_private.require_delivery_case_open(case_row);
  select * into slot from public.delivery_slots where delivery_case_id = case_row.id and status = 'BOOKED' for update;
  if not found then
    raise exception using errcode = '23514', message = 'DELIVERY_SLOT_NOT_BOOKED';
  end if;
  update public.delivery_slots set status = 'CANCELLED', closed_at = now(), closed_by = auth.uid(), close_reason = reason
  where id = slot.id;
  update public.delivery_cases set scheduled_at = null, version = version + 1, updated_at = now() where id = case_row.id;
  perform app_private.log_delivery_event(case_row, 'slot_cancelled', case_row.status, case_row.status, reason);
  perform app_private.delivery_customer_step(case_row, 'SLOT_CANCELLED', 'Delivery slot cancelled',
    'The delivery slot for ' || app_private.delivery_booking_number(case_row) || ' was cancelled: ' || reason, true);
  perform app_private.delivery_audit(case_row, 'slot_cancelled', jsonb_build_object('slot_id', slot.id, 'reason', reason));
  return app_private.delivery_case_result(case_row.id);
end;
$$;
revoke all on function public.cancel_delivery_slot(uuid, bigint, text) from public, anon;
grant execute on function public.cancel_delivery_slot(uuid, bigint, text) to authenticated;

create or replace function public.mark_delivery_customer_informed(
  target_case_id uuid, expected_version bigint, target_channel text, target_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  case_row public.delivery_cases%rowtype;
  slot public.delivery_slots%rowtype;
  note text := nullif(btrim(coalesce(target_note, '')), '');
begin
  if target_channel is null or target_channel not in ('CALL', 'WHATSAPP', 'SMS', 'EMAIL', 'IN_PERSON')
     or char_length(coalesce(note, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_ACTION';
  end if;
  case_row := app_private.lock_delivery_case(target_case_id, expected_version, organization, true);
  perform app_private.require_delivery_case_open(case_row);
  select * into slot from public.delivery_slots where delivery_case_id = case_row.id and status = 'BOOKED' for update;
  if not found then
    raise exception using errcode = '23514', message = 'DELIVERY_SLOT_NOT_BOOKED';
  end if;
  update public.delivery_slots set customer_informed_at = now(), informed_channel = target_channel, informed_by = auth.uid()
  where id = slot.id;
  update public.delivery_cases set version = version + 1, updated_at = now() where id = case_row.id;
  -- Sent by hand: recorded as manual, never as delivered by the CRM (AGENTS.md §22).
  perform app_private.log_delivery_event(case_row, 'customer_informed', case_row.status, case_row.status,
    initcap(replace(lower(target_channel), '_', ' ')) || ' (manual)' || coalesce(' · ' || note, ''),
    jsonb_build_object('channel', target_channel, 'mode', 'MANUAL'));
  perform app_private.delivery_customer_step(case_row, 'CUSTOMER_INFORMED', 'Customer told the delivery slot',
    'Told by ' || lower(replace(target_channel, '_', ' ')) || ' (manual)' || coalesce(': ' || note, '.'), false);
  return app_private.delivery_case_result(case_row.id);
end;
$$;
revoke all on function public.mark_delivery_customer_informed(uuid, bigint, text, text) from public, anon;
grant execute on function public.mark_delivery_customer_informed(uuid, bigint, text, text) to authenticated;

-- ------------------------------------------------------------------ payment override
-- Only the Delivery Manager, with a reason; target_clear removes it.
create or replace function public.override_delivery_payment(
  target_case_id uuid, expected_version bigint, target_reason text, target_clear boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  case_row public.delivery_cases%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
  position jsonb;
begin
  if not app_private.is_delivery_lead(organization) then
    raise exception using errcode = '42501', message = 'DELIVERY_LEAD_REQUIRED';
  end if;
  if not coalesce(target_clear, false) and (reason is null or char_length(reason) not between 3 and 500) then
    raise exception using errcode = '22023', message = 'DELIVERY_REASON_REQUIRED';
  end if;
  case_row := app_private.lock_delivery_case(target_case_id, expected_version, organization, false);
  perform app_private.require_delivery_case_open(case_row);
  position := app_private.delivery_payment_position(case_row);
  if coalesce(target_clear, false) then
    update public.delivery_cases
    set payment_override_at = null, payment_override_by = null, payment_override_reason = null,
        status = case when status = 'READY' and (position->>'due_now')::numeric > 0 then 'PREPARING' else status end,
        ready_at = case when status = 'READY' and (position->>'due_now')::numeric > 0 then null else ready_at end,
        version = version + 1, updated_at = now()
    where id = case_row.id;
  else
    if (position->>'due_now')::numeric <= 0 then
      raise exception using errcode = '23514', message = 'DELIVERY_PAYMENT_ALREADY_COVERED';
    end if;
    update public.delivery_cases
    set payment_override_at = now(), payment_override_by = auth.uid(), payment_override_reason = reason,
        version = version + 1, updated_at = now()
    where id = case_row.id;
  end if;
  perform app_private.log_delivery_event(case_row,
    case when coalesce(target_clear, false) then 'payment_override_removed' else 'payment_override' end,
    case_row.status, (select status from public.delivery_cases where id = case_row.id), reason,
    jsonb_build_object('due_now', position->'due_now'));
  perform app_private.delivery_audit(case_row,
    case when coalesce(target_clear, false) then 'payment_override_removed' else 'payment_override' end,
    jsonb_build_object('reason', reason, 'due_now', position->'due_now', 'balance', position->'balance'));
  return app_private.delivery_case_result(case_row.id);
end;
$$;
revoke all on function public.override_delivery_payment(uuid, bigint, text, boolean) from public, anon;
grant execute on function public.override_delivery_payment(uuid, bigint, text, boolean) to authenticated;

-- ------------------------------------------------------------------ handover
-- target_handover: {delivered_at, odometer_km, fuel_level, keys_handed, walkaround_done,
-- app_setup_done, first_service_due, received_by_name, handed_documents: [code], signature_file_id,
-- photo_file_ids: [uuid], note}. The case must be Ready and still ready; the invoice, insurance
-- policy and RC/TR must be among the documents handed.
create or replace function public.complete_delivery_handover(target_case_id uuid, expected_version bigint, target_handover jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  case_row public.delivery_cases%rowtype;
  readiness jsonb;
  gate text;
  delivered timestamptz;
  odometer integer;
  fuel text;
  keys integer;
  documents text[];
  photos uuid[];
  photo uuid;
  signature uuid;
  service_due date;
  received_by text;
  note text;
  gate_pass text;
  booking_row public.bookings%rowtype;
begin
  if target_handover is null or jsonb_typeof(target_handover) <> 'object'
     or jsonb_typeof(coalesce(target_handover->'handed_documents', '[]'::jsonb)) <> 'array'
     or jsonb_typeof(coalesce(target_handover->'photo_file_ids', '[]'::jsonb)) <> 'array' then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_HANDOVER';
  end if;
  begin
    delivered := coalesce(nullif(target_handover->>'delivered_at', '')::timestamptz, now());
    odometer := nullif(target_handover->>'odometer_km', '')::integer;
    keys := nullif(target_handover->>'keys_handed', '')::integer;
    service_due := nullif(target_handover->>'first_service_due', '')::date;
    signature := nullif(target_handover->>'signature_file_id', '')::uuid;
    select coalesce(array_agg(value::uuid), '{}') into photos from jsonb_array_elements_text(target_handover->'photo_file_ids');
  exception when others then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_HANDOVER';
  end;
  fuel := nullif(upper(btrim(coalesce(target_handover->>'fuel_level', ''))), '');
  received_by := nullif(btrim(coalesce(target_handover->>'received_by_name', '')), '');
  note := nullif(btrim(coalesce(target_handover->>'note', '')), '');
  select coalesce(array_agg(distinct upper(btrim(value))), '{}') into documents
  from jsonb_array_elements_text(coalesce(target_handover->'handed_documents', '[]'::jsonb));
  if delivered > now() + interval '5 minutes' or delivered < now() - interval '3 days'
     or odometer is null or odometer not between 0 and 5000
     or fuel is null or fuel not in ('RESERVE', 'QUARTER', 'HALF', 'THREE_QUARTER', 'FULL')
     or keys is null or keys not between 1 and 4
     or (service_due is not null and service_due < delivered::date)
     or char_length(coalesce(received_by, '')) > 160 or char_length(coalesce(note, '')) > 2000
     or cardinality(photos) > 12 then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_HANDOVER';
  end if;
  if not coalesce((target_handover->>'walkaround_done')::boolean, false) then
    raise exception using errcode = '22023', message = 'DELIVERY_WALKAROUND_REQUIRED';
  end if;
  if not (documents @> array['INVOICE', 'INSURANCE_POLICY', 'RC_OR_TR']) then
    raise exception using errcode = '22023', message = 'DELIVERY_DOCUMENTS_NOT_HANDED';
  end if;
  if cardinality(photos) = 0 then
    raise exception using errcode = '22023', message = 'DELIVERY_PHOTO_REQUIRED';
  end if;
  if signature is null then
    raise exception using errcode = '22023', message = 'DELIVERY_SIGNATURE_REQUIRED';
  end if;

  case_row := app_private.lock_delivery_case(target_case_id, expected_version, organization, true);
  perform app_private.require_delivery_case_open(case_row);
  if case_row.status <> 'READY' then
    raise exception using errcode = '23514', message = 'DELIVERY_NOT_READY';
  end if;
  readiness := app_private.delivery_readiness(case_row);
  gate := app_private.delivery_gate_error(readiness);
  if gate is not null then
    raise exception using errcode = '23514', message = gate;
  end if;
  perform app_private.require_delivery_file(case_row, signature);
  foreach photo in array photos loop
    perform app_private.require_delivery_file(case_row, photo);
  end loop;

  gate_pass := app_private.next_delivery_gate_pass(case_row);
  update public.delivery_slots set status = 'USED', closed_at = now(), closed_by = auth.uid()
  where delivery_case_id = case_row.id and status = 'BOOKED';
  update public.delivery_cases
  set status = 'DELIVERED', delivered_at = delivered, delivered_by = auth.uid(),
      scheduled_at = coalesce(scheduled_at, delivered),
      odometer_km = odometer, fuel_level = fuel, keys_handed = keys,
      walkaround_done = true, app_setup_done = coalesce((target_handover->>'app_setup_done')::boolean, false),
      first_service_due = service_due, received_by_name = received_by,
      handed_documents = documents, photo_file_ids = photos, signature_file_id = signature,
      gate_pass_number = gate_pass, next_followup_at = null,
      version = version + 1, updated_at = now()
  where id = case_row.id;

  select * into booking_row from public.bookings where id = case_row.booking_id;
  perform app_private.log_delivery_event(case_row, 'delivered', 'READY', 'DELIVERED',
    concat_ws(' · ', 'Gate pass ' || gate_pass, odometer || ' km', keys || ' keys', note),
    jsonb_build_object('gate_pass_number', gate_pass, 'documents', documents, 'photos', cardinality(photos),
      'payment_overridden', case_row.payment_override_at is not null));
  perform app_private.delivery_customer_step(case_row, 'DELIVERED', 'Car delivered',
    'Booking ' || booking_row.booking_number || ' handed over on ' || to_char(delivered at time zone 'Asia/Kolkata', 'DD Mon, HH12:MI AM')
      || '. Gate pass ' || gate_pass || '.', true);
  perform app_private.notify_delivery(case_row,
    array(select app_private.customer_care_users(case_row.organization_id, case_row.branch_id))
      || array(select app_private.delivery_desk_users(case_row.organization_id, case_row.branch_id, true)),
    'delivered', 'Car delivered: ' || booking_row.booking_number,
    'Handed over to ' || coalesce(received_by, (select full_name from public.customers where id = case_row.customer_id))
      || '. Ask the customer for feedback.', 'delivered');
  perform app_private.delivery_audit(case_row, 'delivered', jsonb_build_object('gate_pass_number', gate_pass,
    'odometer_km', odometer, 'keys', keys, 'documents', documents, 'photos', cardinality(photos),
    'payment_overridden', case_row.payment_override_at is not null));
  return app_private.delivery_case_result(case_row.id);
end;
$$;
revoke all on function public.complete_delivery_handover(uuid, bigint, jsonb) from public, anon;
grant execute on function public.complete_delivery_handover(uuid, bigint, jsonb) to authenticated;

-- ------------------------------------------------------------------ cancel
create or replace function public.close_delivery_case(target_case_id uuid, expected_version bigint, target_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  case_row public.delivery_cases%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
begin
  if reason is null or char_length(reason) not between 3 and 500 then
    raise exception using errcode = '22023', message = 'DELIVERY_REASON_REQUIRED';
  end if;
  case_row := app_private.lock_delivery_case(target_case_id, expected_version, organization, true);
  perform app_private.require_delivery_case_open(case_row);
  update public.delivery_slots set status = 'CANCELLED', closed_at = now(), closed_by = auth.uid(), close_reason = reason
  where delivery_case_id = case_row.id and status = 'BOOKED';
  update public.delivery_cases
  set status = 'CANCELLED', close_reason = reason, closed_at = now(), closed_by = auth.uid(), ready_at = null,
      scheduled_at = null, next_followup_at = null, version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_delivery_event(case_row, 'cancelled', case_row.status, 'CANCELLED', reason);
  perform app_private.notify_delivery(case_row,
    array(select app_private.delivery_desk_users(case_row.organization_id, case_row.branch_id, true)) || case_row.assigned_user_id,
    'case_cancelled', 'Delivery cancelled: ' || app_private.delivery_booking_number(case_row), reason,
    'cancelled:' || case_row.version);
  perform app_private.delivery_audit(case_row, 'cancelled', jsonb_build_object('reason', reason));
  return app_private.delivery_case_result(case_row.id);
end;
$$;
revoke all on function public.close_delivery_case(uuid, bigint, text) from public, anon;
grant execute on function public.close_delivery_case(uuid, bigint, text) to authenticated;

-- ------------------------------------------------------------------ bays and settings
-- target_bay: {branch_id, name, active, sort_order}. A bay with future bookings cannot be switched off.
create or replace function public.save_delivery_bay(target_bay_id uuid, expected_version bigint, target_bay jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  bay public.delivery_bays%rowtype;
  bay_name text := nullif(btrim(coalesce(target_bay->>'name', '')), '');
  branch uuid;
  is_active boolean := coalesce((target_bay->>'active')::boolean, true);
  order_value integer := coalesce(nullif(target_bay->>'sort_order', '')::integer, 0);
begin
  if not app_private.is_delivery_lead(organization) then
    raise exception using errcode = '42501', message = 'DELIVERY_LEAD_REQUIRED';
  end if;
  if bay_name is null or char_length(bay_name) not between 2 and 60 or order_value not between 0 and 100 then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_BAY';
  end if;
  if target_bay_id is null then
    branch := nullif(target_bay->>'branch_id', '')::uuid;
    if branch is null or not app_private.can_access_branch(organization, branch)
       or not exists (select 1 from public.branches where id = branch and organization_id = organization and deleted_at is null) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    begin
      insert into public.delivery_bays (organization_id, branch_id, name, active, sort_order, created_by)
      values (organization, branch, bay_name, is_active, order_value, auth.uid())
      returning * into bay;
    exception when unique_violation then
      raise exception using errcode = 'PT409', message = 'DELIVERY_BAY_EXISTS';
    end;
  else
    select * into bay from public.delivery_bays
    where id = target_bay_id and organization_id = organization and deleted_at is null for update;
    if not found or not app_private.can_access_branch(organization, bay.branch_id) then
      raise exception using errcode = 'P0002', message = 'DELIVERY_BAY_NOT_FOUND';
    end if;
    if bay.version <> expected_version then
      raise exception using errcode = 'PT409', message = 'DELIVERY_BAY_VERSION_CONFLICT';
    end if;
    if not is_active and exists (select 1 from public.delivery_slots where bay_id = bay.id and status = 'BOOKED' and starts_at >= now()) then
      raise exception using errcode = '23514', message = 'DELIVERY_BAY_HAS_SLOTS';
    end if;
    begin
      update public.delivery_bays set name = bay_name, active = is_active, sort_order = order_value,
        version = version + 1, updated_at = now()
      where id = bay.id returning * into bay;
    exception when unique_violation then
      raise exception using errcode = 'PT409', message = 'DELIVERY_BAY_EXISTS';
    end;
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), case when target_bay_id is null then 'delivery_bay.created' else 'delivery_bay.updated' end,
    'delivery_bay', bay.id::text, bay.branch_id, jsonb_build_object('name', bay.name, 'active', bay.active));
  return jsonb_build_object('id', bay.id, 'version', bay.version);
end;
$$;
revoke all on function public.save_delivery_bay(uuid, bigint, jsonb) from public, anon;
grant execute on function public.save_delivery_bay(uuid, bigint, jsonb) to authenticated;

-- target_settings: {slot_minutes, day_start, day_end, days_ahead}.
create or replace function public.save_delivery_settings(expected_version bigint, target_settings jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.delivery_actor_org('delivery.manage');
  settings public.delivery_settings%rowtype;
  minutes integer;
  starts time;
  ends time;
  ahead integer;
begin
  if not app_private.is_delivery_lead(organization) then
    raise exception using errcode = '42501', message = 'DELIVERY_LEAD_REQUIRED';
  end if;
  perform app_private.ensure_delivery_defaults(organization);
  select * into settings from public.delivery_settings where organization_id = organization for update;
  if settings.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'DELIVERY_SETTINGS_VERSION_CONFLICT';
  end if;
  begin
    minutes := coalesce(nullif(target_settings->>'slot_minutes', '')::integer, settings.slot_minutes);
    starts := coalesce(nullif(target_settings->>'day_start', '')::time, settings.day_start);
    ends := coalesce(nullif(target_settings->>'day_end', '')::time, settings.day_end);
    ahead := coalesce(nullif(target_settings->>'days_ahead', '')::integer, settings.days_ahead);
  exception when others then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_SETTINGS';
  end;
  if minutes not between 15 and 240 or ends <= starts or ahead not between 1 and 180
     or ends - starts < make_interval(mins => minutes) then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_SETTINGS';
  end if;
  update public.delivery_settings
  set slot_minutes = minutes, day_start = starts, day_end = ends, days_ahead = ahead,
      version = version + 1, updated_by = auth.uid(), updated_at = now()
  where organization_id = organization returning * into settings;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'delivery_settings.updated', 'delivery_settings', organization::text,
    jsonb_build_object('slot_minutes', minutes, 'day_start', starts, 'day_end', ends, 'days_ahead', ahead));
  return jsonb_build_object('version', settings.version);
end;
$$;
revoke all on function public.save_delivery_settings(bigint, jsonb) from public, anon;
grant execute on function public.save_delivery_settings(bigint, jsonb) to authenticated;

-- ------------------------------------------------------------------ retired
-- The old generic checklist (moved by the old statuses) and PDI functions (no scope checks) are
-- replaced by set_delivery_checklist and save_delivery_pdi.
revoke execute on function public.save_delivery_checklist(uuid, jsonb, uuid) from public, anon, authenticated;
revoke execute on function public.set_delivery_checklist_item(uuid, bigint, boolean, uuid) from public, anon, authenticated;
revoke execute on function public.get_or_create_pdi_inspection(uuid) from public, anon, authenticated;
revoke execute on function public.save_pdi_inspection(uuid, jsonb, text, boolean) from public, anon, authenticated;
revoke execute on function public.update_pdi_item_result(uuid, text, text, text) from public, anon, authenticated;
revoke execute on function public.complete_pdi_inspection(uuid, text) from public, anon, authenticated;
