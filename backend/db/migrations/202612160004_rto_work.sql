-- RTO desk work (owner plan 2026-12-16). Every change goes through these functions: rto.manage,
-- the case's branch, and -- for anyone below RTO Manager -- the case must be theirs. A stale
-- version is refused with PT409. Each change is written to the case timeline and audit_logs; the
-- steps a customer cares about also reach the Customer 360 timeline and the booking's Sales
-- Consultant.
--
--   update_rto_case_work     take / release / assign / note / follow-up / priority / reopen
--   assign_rto_cases         bulk assign (RTO Manager)
--   update_rto_case_details  registration type, buyer as on invoice, office, invoice value, fuel,
--                            choice number, loan bank
--   set_rto_document         attach / seen in person / verify / reject / reset / waive / require
--   add_rto_document         an extra paper the RTO asked for
--   save_rto_payment         road tax and fees paid (one line each) / void a line
--   rto_vahan_step           submit, query raised, resubmit, temporary registration, number allotted,
--                            temporary handed over, correct the number (Manager)
--   update_rto_plate_rc      number plate and RC card steps, one case or many
--   close_rto_case           cancelled, always with a reason
--   log_rto_customer_message documents list, number allotted or RC ready, sent by hand
--   save_rto_office, save_rto_document_type, save_rto_fee_rate, save_rto_settings (RTO Manager)

-- ------------------------------------------------------------------ shared
create or replace function app_private.lock_rto_case(
  target_case_id uuid, expected_version bigint, organization uuid, require_owner boolean default true
)
returns public.rto_cases
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.rto_cases%rowtype;
begin
  select * into case_row from public.rto_cases
  where id = target_case_id and organization_id = organization and deleted_at is null for update;
  if not found or not app_private.can_access_branch(organization, case_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'RTO_CASE_NOT_FOUND';
  end if;
  if expected_version is not null and case_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'RTO_CASE_VERSION_CONFLICT';
  end if;
  if require_owner and not app_private.is_rto_lead(organization)
     and case_row.assigned_user_id is distinct from auth.uid() then
    raise exception using errcode = '42501', message = 'RTO_CASE_NOT_YOURS';
  end if;
  return case_row;
end;
$$;
revoke all on function app_private.lock_rto_case(uuid, bigint, uuid, boolean) from public, anon, authenticated;

create or replace function app_private.require_rto_case_open(case_row public.rto_cases)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if case_row.status = 'CANCELLED' then
    raise exception using errcode = '23514', message = 'RTO_CASE_CLOSED';
  end if;
  if case_row.status = 'COMPLETED' then
    raise exception using errcode = '23514', message = 'RTO_CASE_COMPLETED';
  end if;
end;
$$;

create or replace function app_private.rto_audit(case_row public.rto_cases, target_action text, target_metadata jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (case_row.organization_id, auth.uid(), 'rto_case.' || target_action, 'rto_case',
    case_row.id::text, case_row.branch_id, coalesce(target_metadata, '{}'::jsonb));
$$;
revoke all on function app_private.rto_audit(public.rto_cases, text, jsonb) from public, anon, authenticated;

-- A step the customer's history should show, plus a note to the booking's Sales Consultant.
create or replace function app_private.rto_customer_step(
  case_row public.rto_cases, target_stage text, target_title text, target_body text, notify_consultant boolean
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
  values (case_row.organization_id, case_row.customer_id, booking_row.lead_id, 'RTO_' || target_stage,
    auth.uid(), jsonb_build_object('rto_case_id', case_row.id, 'booking_id', booking_row.id,
      'booking_number', booking_row.booking_number, 'title', target_title, 'detail', target_body));
  if notify_consultant and booking_row.assigned_user_id is not null then
    insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type,
      resource_id, dedupe_key)
    select case_row.organization_id, booking_row.assigned_user_id, 'rto.' || lower(target_stage), target_title,
      target_body, case when booking_row.lead_id is not null then 'lead' end, booking_row.lead_id,
      'rto:' || case_row.id || ':' || lower(target_stage) || ':' || case_row.version
    from public.profiles profile_row
    where profile_row.id = booking_row.assigned_user_id and profile_row.active and profile_row.deleted_at is null
      and profile_row.id is distinct from auth.uid()
    on conflict do nothing;
  end if;
end;
$$;
revoke all on function app_private.rto_customer_step(public.rto_cases, text, text, text, boolean) from public, anon, authenticated;

create or replace function app_private.rto_case_result(target_case_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('id', id, 'status', status, 'version', version, 'assigned_user_id', assigned_user_id)
  from public.rto_cases where id = target_case_id;
$$;
revoke all on function app_private.rto_case_result(uuid) from public, anon, authenticated;

create or replace function app_private.rto_booking_number(case_row public.rto_cases)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select booking_number from public.bookings where id = case_row.booking_id;
$$;
revoke all on function app_private.rto_booking_number(public.rto_cases) from public, anon, authenticated;

-- A file the caller attaches to the case must have been uploaded for this case.
create or replace function app_private.require_rto_file(case_row public.rto_cases, target_file_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if target_file_id is not null and not exists (
    select 1 from public.object_files file_row
    where file_row.id = target_file_id and file_row.organization_id = case_row.organization_id
      and file_row.resource_type = 'rto_case' and file_row.resource_id = case_row.id
      and file_row.deleted_at is null) then
    raise exception using errcode = '22023', message = 'RTO_FILE_INVALID';
  end if;
end;
$$;
revoke all on function app_private.require_rto_file(public.rto_cases, uuid) from public, anon, authenticated;

-- Number plate and RC both done -> the case is Completed.
create or replace function app_private.rto_complete_if_done(target_case_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.rto_cases%rowtype;
begin
  select * into case_row from public.rto_cases where id = target_case_id;
  if case_row.status <> 'REGISTERED' or case_row.plate_fitment_uploaded_at is null
     or not (case_row.rc_handed_at is not null or (case_row.rc_sent_direct and case_row.rc_dispatched_at is not null)) then
    return false;
  end if;
  update public.rto_cases set status = 'COMPLETED', completed_at = now(), next_followup_at = null,
    version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_rto_event(case_row, 'completed', 'REGISTERED', 'COMPLETED',
    'Number plate fitted and RC card with the customer');
  perform app_private.rto_customer_step(case_row, 'COMPLETED', 'Registration complete',
    'Number plate fitted and RC card handed over for ' || case_row.registration_number || '.', false);
  return true;
end;
$$;
revoke all on function app_private.rto_complete_if_done(uuid) from public, anon, authenticated;

-- ------------------------------------------------------------------ work on the case
create or replace function public.update_rto_case_work(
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
  organization uuid := app_private.rto_actor_org('rto.manage');
  lead boolean := app_private.is_rto_lead(organization);
  case_row public.rto_cases%rowtype;
  note text := nullif(btrim(coalesce(target_note, '')), '');
  event_name text;
  assignee_name text;
begin
  if target_action not in ('TAKE', 'RELEASE', 'ASSIGN', 'NOTE', 'FOLLOWUP', 'PRIORITY', 'REOPEN')
     or char_length(coalesce(note, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_RTO_ACTION';
  end if;
  case_row := app_private.lock_rto_case(target_case_id, expected_version, organization,
    target_action in ('NOTE', 'FOLLOWUP', 'PRIORITY'));

  if target_action = 'TAKE' then
    perform app_private.require_rto_case_open(case_row);
    if case_row.assigned_user_id is not null and case_row.assigned_user_id <> auth.uid() then
      raise exception using errcode = 'PT409', message = 'RTO_CASE_ALREADY_TAKEN';
    end if;
    update public.rto_cases set assigned_user_id = auth.uid(), claimed_at = now(),
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'taken';
  elsif target_action = 'RELEASE' then
    if case_row.assigned_user_id is distinct from auth.uid() and not lead then
      raise exception using errcode = '42501', message = 'RTO_CASE_NOT_YOURS';
    end if;
    perform app_private.require_rto_case_open(case_row);
    update public.rto_cases set assigned_user_id = null, claimed_at = null,
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'released';
  elsif target_action = 'ASSIGN' then
    if not lead then
      raise exception using errcode = '42501', message = 'RTO_LEAD_REQUIRED';
    end if;
    perform app_private.require_rto_case_open(case_row);
    if target_assignee is null or not exists (
      select 1 from app_private.rto_desk_users(organization, case_row.branch_id) person where person = target_assignee) then
      raise exception using errcode = '22023', message = 'RTO_ASSIGNEE_INVALID';
    end if;
    update public.rto_cases set assigned_user_id = target_assignee, claimed_at = now(),
      version = version + 1, updated_at = now() where id = case_row.id;
    select full_name into assignee_name from public.profiles where id = target_assignee;
    note := coalesce(note || ' · ', '') || 'to ' || assignee_name;
    event_name := 'assigned';
    perform app_private.notify_rto(case_row, array[target_assignee], 'assigned', 'RTO case assigned to you',
      'RTO-' || app_private.rto_booking_number(case_row)
        || ' is now yours' || coalesce(': ' || nullif(btrim(target_note), ''), '.'),
      'assigned:' || (case_row.version + 1));
  elsif target_action = 'FOLLOWUP' then
    if case_row.status = 'CANCELLED' then
      raise exception using errcode = '23514', message = 'RTO_CASE_CLOSED';
    end if;
    if target_followup_at is not null and (target_followup_at < now() - interval '1 day' or target_followup_at > now() + interval '180 days') then
      raise exception using errcode = '22023', message = 'INVALID_RTO_FOLLOWUP';
    end if;
    update public.rto_cases set next_followup_at = target_followup_at, followup_note = note,
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := case when target_followup_at is null then 'followup_cleared' else 'followup_set' end;
  elsif target_action = 'PRIORITY' then
    if target_priority is null or target_priority not in ('LOW', 'NORMAL', 'HIGH', 'URGENT') then
      raise exception using errcode = '22023', message = 'INVALID_RTO_ACTION';
    end if;
    update public.rto_cases set priority = target_priority, version = version + 1, updated_at = now()
    where id = case_row.id;
    event_name := 'priority';
    note := coalesce(note || ' · ', '') || initcap(lower(target_priority));
  elsif target_action = 'REOPEN' then
    if not lead then
      raise exception using errcode = '42501', message = 'RTO_LEAD_REQUIRED';
    end if;
    if case_row.status <> 'CANCELLED' then
      raise exception using errcode = '23514', message = 'RTO_CASE_NOT_CLOSED';
    end if;
    if note is null then
      raise exception using errcode = '22023', message = 'RTO_REASON_REQUIRED';
    end if;
    update public.rto_cases
    set status = case when registration_number is not null then 'REGISTERED'
                      when tr_number is not null and tr_valid_until >= current_date then 'TEMPORARY'
                      when application_number is not null then 'SUBMITTED'
                      else 'DOCUMENTS' end,
      close_reason = null, closed_at = null, closed_by = null, version = version + 1, updated_at = now()
    where id = case_row.id;
    perform app_private.sync_rto_case_checklist(case_row.id);
    event_name := 'reopened';
  else
    if note is null then
      raise exception using errcode = '22023', message = 'RTO_NOTE_REQUIRED';
    end if;
    update public.rto_cases set version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'note';
  end if;

  perform app_private.log_rto_event(case_row, event_name, case_row.status,
    (select status from public.rto_cases where id = case_row.id), note,
    jsonb_build_object('followup_at', target_followup_at, 'assignee', target_assignee));
  perform app_private.rto_audit(case_row, event_name, jsonb_build_object('note', note,
    'assignee', target_assignee, 'followup_at', target_followup_at, 'priority', target_priority));
  return app_private.rto_case_result(case_row.id);
end;
$$;
revoke all on function public.update_rto_case_work(uuid, bigint, text, text, uuid, timestamptz, text) from public, anon;
grant execute on function public.update_rto_case_work(uuid, bigint, text, text, uuid, timestamptz, text) to authenticated;

create or replace function public.assign_rto_cases(target_case_ids uuid[], target_assignee uuid, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.manage');
  target uuid;
  case_row public.rto_cases%rowtype;
  assigned integer := 0;
  skipped integer := 0;
begin
  if not app_private.is_rto_lead(organization) then
    raise exception using errcode = '42501', message = 'RTO_LEAD_REQUIRED';
  end if;
  if target_case_ids is null or cardinality(target_case_ids) = 0 or cardinality(target_case_ids) > 100 then
    raise exception using errcode = '22023', message = 'INVALID_RTO_ACTION';
  end if;
  foreach target in array target_case_ids loop
    select * into case_row from public.rto_cases
    where id = target and organization_id = organization and deleted_at is null for update;
    if not found or not app_private.can_access_branch(organization, case_row.branch_id)
       or case_row.status in ('CANCELLED', 'COMPLETED')
       or not exists (select 1 from app_private.rto_desk_users(organization, case_row.branch_id) person
                      where person = target_assignee) then
      skipped := skipped + 1;
      continue;
    end if;
    perform public.update_rto_case_work(case_row.id, case_row.version, 'ASSIGN', target_note, target_assignee);
    assigned := assigned + 1;
  end loop;
  return jsonb_build_object('assigned', assigned, 'skipped', skipped);
end;
$$;
revoke all on function public.assign_rto_cases(uuid[], uuid, text) from public, anon;
grant execute on function public.assign_rto_cases(uuid[], uuid, text) to authenticated;

-- ------------------------------------------------------------------ overview details
create or replace function public.update_rto_case_details(target_case_id uuid, expected_version bigint, target_details jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.manage');
  case_row public.rto_cases%rowtype;
  details jsonb := coalesce(target_details, '{}'::jsonb);
  next_type text;
  next_office uuid;
  next_choice text;
  choice_days integer;
  changed text[];
begin
  if jsonb_typeof(details) <> 'object' then
    raise exception using errcode = '22023', message = 'INVALID_RTO_DETAILS';
  end if;
  case_row := app_private.lock_rto_case(target_case_id, expected_version, organization);
  perform app_private.require_rto_case_open(case_row);
  -- What goes on the application is fixed once it is on Vahan; a query reopens it.
  if case_row.status not in ('DOCUMENTS', 'QUERY_RAISED')
     and (details ?| array['registration_type', 'buyer_type', 'buyer_name', 'buyer_address', 'rto_office_id',
                           'invoice_value', 'fuel', 'choice_number', 'hypothecation_bank']) then
    raise exception using errcode = '23514', message = 'RTO_APPLICATION_LOCKED';
  end if;
  next_type := coalesce(nullif(details ->> 'registration_type', ''), case_row.registration_type);
  if next_type not in ('PERMANENT', 'TEMPORARY', 'BH') then
    raise exception using errcode = '22023', message = 'INVALID_RTO_DETAILS';
  end if;
  next_office := case when details ? 'rto_office_id' then nullif(details ->> 'rto_office_id', '')::uuid else case_row.rto_office_id end;
  if next_office is not null and not exists (select 1 from public.rto_offices office_row
      where office_row.id = next_office and office_row.organization_id = organization
        and office_row.deleted_at is null and office_row.active) then
    raise exception using errcode = '22023', message = 'RTO_OFFICE_INVALID';
  end if;
  next_choice := case when details ? 'choice_number'
                      then nullif(upper(regexp_replace(coalesce(details ->> 'choice_number', ''), '[\s\-.]', '', 'g')), '')
                      else case_row.choice_number end;
  select choice_validity_days into choice_days from public.rto_settings where organization_id = organization;

  select array_agg(key) into changed from jsonb_object_keys(details) key;
  begin
    update public.rto_cases set
      registration_type = next_type,
      buyer_type = coalesce(nullif(details ->> 'buyer_type', ''), buyer_type),
      buyer_name = case when details ? 'buyer_name' then nullif(btrim(details ->> 'buyer_name'), '') else buyer_name end,
      buyer_address = case when details ? 'buyer_address' then nullif(btrim(details ->> 'buyer_address'), '') else buyer_address end,
      rto_office_id = next_office,
      invoice_value = case when details ? 'invoice_value' then nullif(details ->> 'invoice_value', '')::numeric else invoice_value end,
      fuel = case when details ? 'fuel' then nullif(details ->> 'fuel', '') else fuel end,
      hypothecation_bank = case when details ? 'hypothecation_bank' then nullif(btrim(details ->> 'hypothecation_bank'), '') else hypothecation_bank end,
      choice_number = next_choice,
      choice_fee = case when next_choice is null then null
                        when details ? 'choice_fee' then nullif(details ->> 'choice_fee', '')::numeric else choice_fee end,
      choice_valid_until = case when next_choice is null then null
                                when details ? 'choice_valid_until' then nullif(details ->> 'choice_valid_until', '')::date
                                when choice_valid_until is null then current_date + coalesce(choice_days, 90)
                                else choice_valid_until end,
      notes = case when details ? 'notes' then nullif(btrim(details ->> 'notes'), '') else notes end,
      version = version + 1, updated_at = now()
    where id = case_row.id
    returning * into case_row;
  exception
    when check_violation or invalid_text_representation or invalid_datetime_format or numeric_value_out_of_range then
      raise exception using errcode = '22023', message = 'INVALID_RTO_DETAILS';
  end;
  update public.rto_cases set estimated_amount = (app_private.rto_fee_estimate(case_row)->>'total')::numeric
  where id = case_row.id;
  perform app_private.sync_rto_case_checklist(case_row.id);
  perform app_private.log_rto_event(case_row, 'details_updated', case_row.status, case_row.status,
    array_to_string(changed, ', '), details - 'notes');
  perform app_private.rto_audit(case_row, 'details_updated', details);
  return app_private.rto_case_result(case_row.id);
end;
$$;
revoke all on function public.update_rto_case_details(uuid, bigint, jsonb) from public, anon;
grant execute on function public.update_rto_case_details(uuid, bigint, jsonb) to authenticated;

-- ------------------------------------------------------------------ documents
-- The RTO desk (its own case, or the Manager) or the booking's Sales Consultant may attach.
create or replace function app_private.can_attach_rto_document(case_row public.rto_cases)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.has_permission(case_row.organization_id, 'document.upload') and (
    (app_private.has_permission(case_row.organization_id, 'rto.manage')
     and app_private.can_access_branch(case_row.organization_id, case_row.branch_id)
     and (app_private.is_rto_lead(case_row.organization_id) or case_row.assigned_user_id = auth.uid()))
    or exists (
      select 1 from public.bookings booking_row
      where booking_row.id = case_row.booking_id and booking_row.deleted_at is null
        and app_private.has_permission(case_row.organization_id, 'booking.view')
        and app_private.can_access_record(case_row.organization_id, booking_row.branch_id, booking_row.team_id,
                                          booking_row.assigned_user_id)));
$$;
revoke all on function app_private.can_attach_rto_document(public.rto_cases) from public, anon, authenticated;

create or replace function public.set_rto_document(
  target_document_id uuid,
  expected_version bigint,
  target_action text,
  target_object_file_id uuid default null,
  target_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  document_row public.rto_case_documents%rowtype;
  case_row public.rto_cases%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
  next_status text;
  rto_worker boolean;
begin
  if auth.uid() is null or organization is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if target_action not in ('ATTACH', 'SEEN_OFFLINE', 'VERIFY', 'REJECT', 'RESET', 'WAIVE', 'REQUIRE')
     or char_length(coalesce(reason, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_RTO_DOCUMENT_ACTION';
  end if;
  select * into document_row from public.rto_case_documents
  where id = target_document_id and organization_id = organization and superseded_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'RTO_DOCUMENT_NOT_FOUND';
  end if;
  select * into case_row from public.rto_cases where id = document_row.rto_case_id for update;
  if case_row.deleted_at is not null then
    raise exception using errcode = 'P0002', message = 'RTO_DOCUMENT_NOT_FOUND';
  end if;
  if document_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'RTO_DOCUMENT_VERSION_CONFLICT';
  end if;
  perform app_private.require_rto_case_open(case_row);
  rto_worker := app_private.has_permission(organization, 'rto.manage')
    and app_private.can_access_branch(organization, case_row.branch_id)
    and (app_private.is_rto_lead(organization) or case_row.assigned_user_id = auth.uid());

  if target_action = 'ATTACH' then
    if not app_private.can_attach_rto_document(case_row) then
      raise exception using errcode = '42501', message = 'RTO_DOCUMENT_UPLOAD_DENIED';
    end if;
    if target_object_file_id is null then
      raise exception using errcode = '22023', message = 'RTO_FILE_INVALID';
    end if;
    perform app_private.require_rto_file(case_row, target_object_file_id);
    update public.rto_case_documents set status = 'RECEIVED', object_file_id = target_object_file_id,
      seen_offline = false, reject_reason = null, note = null, uploaded_by = auth.uid(), uploaded_at = now(),
      verified_by = null, verified_at = null, version = version + 1, updated_at = now()
    where id = document_row.id;
    next_status := 'RECEIVED';
    if not rto_worker then
      perform app_private.notify_rto(case_row,
        array[case_row.assigned_user_id]
          || array(select app_private.rto_desk_users(case_row.organization_id, case_row.branch_id, true)),
        'document_uploaded', 'Document uploaded: ' || document_row.document_type,
        'Sales added ' || document_row.document_type || ' to RTO-'
          || app_private.rto_booking_number(case_row) || '. Check it.',
        'doc:' || document_row.id || ':' || (document_row.version + 1));
    end if;
  else
    if not rto_worker then
      raise exception using errcode = '42501', message = 'RTO_CASE_NOT_YOURS';
    end if;
    if target_action = 'SEEN_OFFLINE' then
      update public.rto_case_documents set status = 'VERIFIED', seen_offline = true, reject_reason = null,
        verified_by = auth.uid(), verified_at = now(), version = version + 1, updated_at = now()
      where id = document_row.id;
      next_status := 'VERIFIED';
    elsif target_action = 'VERIFY' then
      if document_row.status <> 'RECEIVED' then
        raise exception using errcode = '23514', message = 'RTO_DOCUMENT_NOT_RECEIVED';
      end if;
      update public.rto_case_documents set status = 'VERIFIED', verified_by = auth.uid(), verified_at = now(),
        version = version + 1, updated_at = now() where id = document_row.id;
      next_status := 'VERIFIED';
    elsif target_action = 'REJECT' then
      if reason is null or char_length(reason) < 3 then
        raise exception using errcode = '22023', message = 'RTO_REASON_REQUIRED';
      end if;
      update public.rto_case_documents set status = 'REJECTED', reject_reason = reason,
        verified_by = auth.uid(), verified_at = now(), version = version + 1, updated_at = now()
      where id = document_row.id;
      next_status := 'REJECTED';
      perform app_private.rto_customer_step(case_row, 'DOCUMENT_REJECTED',
        document_row.document_type || ' needs to be given again',
        'RTO could not accept ' || document_row.document_type || ': ' || reason || '. Please ask the customer.', true);
    elsif target_action = 'RESET' then
      update public.rto_case_documents set status = 'MISSING', object_file_id = null, seen_offline = false,
        reject_reason = null, note = null, uploaded_by = null, uploaded_at = null, verified_by = null, verified_at = null,
        version = version + 1, updated_at = now() where id = document_row.id;
      next_status := 'MISSING';
    else
      if not app_private.is_rto_lead(organization) then
        raise exception using errcode = '42501', message = 'RTO_LEAD_REQUIRED';
      end if;
      if target_action = 'WAIVE' and reason is null then
        raise exception using errcode = '22023', message = 'RTO_REASON_REQUIRED';
      end if;
      update public.rto_case_documents set required = (target_action = 'REQUIRE'),
        note = case when target_action = 'WAIVE' then 'Not needed: ' || reason else note end,
        version = version + 1, updated_at = now() where id = document_row.id;
      next_status := document_row.status;
    end if;
  end if;

  update public.rto_cases set last_activity_at = now(), updated_at = now() where id = case_row.id;
  insert into public.rto_case_events (organization_id, rto_case_id, event, from_status, to_status, actor_id, note, metadata)
  values (organization, case_row.id, 'document_' || lower(target_action), document_row.status, next_status,
    auth.uid(), document_row.document_type || coalesce(': ' || reason, ''),
    jsonb_build_object('document_id', document_row.id, 'doc_group', document_row.doc_group));
  perform app_private.rto_audit(case_row, 'document_' || lower(target_action),
    jsonb_build_object('document_id', document_row.id, 'document_type', document_row.document_type,
      'object_file_id', target_object_file_id, 'reason', reason));
  return jsonb_build_object('id', document_row.id, 'status', next_status,
    'version', (select version from public.rto_case_documents where id = document_row.id));
end;
$$;
revoke all on function public.set_rto_document(uuid, bigint, text, uuid, text) from public, anon;
grant execute on function public.set_rto_document(uuid, bigint, text, uuid, text) to authenticated;

create or replace function public.add_rto_document(target_case_id uuid, target_name text, target_required boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.manage');
  case_row public.rto_cases%rowtype;
  name text := btrim(coalesce(target_name, ''));
  inserted uuid;
begin
  if char_length(name) not between 2 and 120 then
    raise exception using errcode = '22023', message = 'INVALID_RTO_DOCUMENT';
  end if;
  case_row := app_private.lock_rto_case(target_case_id, null, organization);
  perform app_private.require_rto_case_open(case_row);
  if exists (select 1 from public.rto_case_documents where rto_case_id = case_row.id
             and superseded_at is null and doc_group = case_row.buyer_type and lower(btrim(document_type)) = lower(name)) then
    raise exception using errcode = '23505', message = 'RTO_DOCUMENT_EXISTS';
  end if;
  insert into public.rto_case_documents (organization_id, rto_case_id, document_type, doc_group, required,
    sort_order, status)
  values (organization, case_row.id, name, case_row.buyer_type, coalesce(target_required, true), 500, 'MISSING')
  returning id into inserted;
  perform app_private.log_rto_event(case_row, 'document_added', case_row.status, case_row.status, name);
  perform app_private.rto_audit(case_row, 'document_added', jsonb_build_object('name', name));
  return jsonb_build_object('id', inserted);
end;
$$;
revoke all on function public.add_rto_document(uuid, text, boolean) from public, anon;
grant execute on function public.add_rto_document(uuid, text, boolean) to authenticated;

-- ------------------------------------------------------------------ tax and fees
-- ADD: payment = {lines: [{fee_code, name, amount}], paid_on, payment_mode, reference, receipt_file_id}
-- VOID: payment = {payment_id, reason}. Road tax paid marks the case paid.
create or replace function public.save_rto_payment(
  target_case_id uuid, expected_version bigint, target_action text, target_payment jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.manage');
  case_row public.rto_cases%rowtype;
  payment jsonb := coalesce(target_payment, '{}'::jsonb);
  line jsonb;
  paid_on date;
  mode text;
  receipt uuid;
  added integer := 0;
  total numeric := 0;
  payment_row public.rto_case_payments%rowtype;
  reason text;
begin
  if target_action not in ('ADD', 'VOID') or jsonb_typeof(payment) <> 'object' then
    raise exception using errcode = '22023', message = 'INVALID_RTO_PAYMENT';
  end if;
  case_row := app_private.lock_rto_case(target_case_id, expected_version, organization);
  perform app_private.require_rto_case_open(case_row);

  if target_action = 'ADD' then
    if case_row.status not in ('DOCUMENTS', 'QUERY_RAISED', 'SUBMITTED', 'TEMPORARY') then
      raise exception using errcode = '23514', message = 'RTO_PAYMENT_LOCKED';
    end if;
    begin
      paid_on := coalesce(nullif(payment ->> 'paid_on', '')::date, current_date);
      receipt := nullif(payment ->> 'receipt_file_id', '')::uuid;
    exception
      when invalid_text_representation or invalid_datetime_format then
        raise exception using errcode = '22023', message = 'INVALID_RTO_PAYMENT';
    end;
    mode := coalesce(nullif(payment ->> 'payment_mode', ''), 'ONLINE');
    if paid_on > current_date or paid_on < current_date - 365
       or jsonb_typeof(payment -> 'lines') <> 'array' or jsonb_array_length(payment -> 'lines') = 0
       or jsonb_array_length(payment -> 'lines') > 12
       or char_length(coalesce(payment ->> 'reference', '')) > 120 then
      raise exception using errcode = '22023', message = 'INVALID_RTO_PAYMENT';
    end if;
    perform app_private.require_rto_file(case_row, receipt);
    begin
      for line in select * from jsonb_array_elements(payment -> 'lines') loop
        insert into public.rto_case_payments (organization_id, rto_case_id, fee_code, name, amount, paid_on,
          payment_mode, reference, receipt_file_id, created_by)
        values (organization, case_row.id, line ->> 'fee_code',
          coalesce(nullif(btrim(line ->> 'name'), ''), initcap(replace(lower(line ->> 'fee_code'), '_', ' '))),
          (line ->> 'amount')::numeric, paid_on, mode, nullif(btrim(payment ->> 'reference'), ''), receipt, auth.uid());
        added := added + 1;
        total := total + (line ->> 'amount')::numeric;
      end loop;
    exception
      when check_violation or not_null_violation or invalid_text_representation or numeric_value_out_of_range then
        raise exception using errcode = '22023', message = 'INVALID_RTO_PAYMENT';
    end;
  else
    reason := nullif(btrim(coalesce(payment ->> 'reason', '')), '');
    if reason is null or char_length(reason) not between 3 and 300 then
      raise exception using errcode = '22023', message = 'RTO_REASON_REQUIRED';
    end if;
    if case_row.status not in ('DOCUMENTS', 'QUERY_RAISED') then
      raise exception using errcode = '23514', message = 'RTO_PAYMENT_LOCKED';
    end if;
    select * into payment_row from public.rto_case_payments
    where id = nullif(payment ->> 'payment_id', '')::uuid and rto_case_id = case_row.id and voided_at is null
    for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'RTO_PAYMENT_NOT_FOUND';
    end if;
    update public.rto_case_payments set voided_at = now(), voided_by = auth.uid(), void_reason = reason
    where id = payment_row.id;
    total := -payment_row.amount;
  end if;

  update public.rto_cases set
    paid_amount = coalesce((select sum(amount) from public.rto_case_payments
                            where rto_case_id = case_row.id and voided_at is null), 0),
    tax_paid_at = case when exists (select 1 from public.rto_case_payments
                                    where rto_case_id = case_row.id and voided_at is null and fee_code = 'ROAD_TAX')
                       then coalesce(tax_paid_at, now()) end,
    version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_rto_event(case_row, case when target_action = 'ADD' then 'payment_added' else 'payment_voided' end,
    case_row.status, case_row.status,
    case when target_action = 'ADD' then added || ' line' || case when added = 1 then '' else 's' end || ', ₹'
           || to_char(total, 'FM99,99,99,999') || coalesce(' · ' || nullif(btrim(payment ->> 'reference'), ''), '')
         else payment_row.name || ' ₹' || to_char(payment_row.amount, 'FM99,99,99,999') || ': ' || reason end,
    jsonb_build_object('amount', total));
  perform app_private.rto_audit(case_row, case when target_action = 'ADD' then 'payment_added' else 'payment_voided' end,
    payment);
  return app_private.rto_case_result(case_row.id);
end;
$$;
revoke all on function public.save_rto_payment(uuid, bigint, text, jsonb) from public, anon;
grant execute on function public.save_rto_payment(uuid, bigint, text, jsonb) to authenticated;

-- ------------------------------------------------------------------ Vahan
--   SUBMIT        {application_number, submitted_on?}            DOCUMENTS/TEMPORARY -> SUBMITTED
--   QUERY         {reason}                                        SUBMITTED -> QUERY_RAISED
--   RESUBMIT      {note?}                                         QUERY_RAISED -> SUBMITTED
--   TEMPORARY     {tr_number, valid_until?, issued_on?}           DOCUMENTS/SUBMITTED/QUERY_RAISED -> TEMPORARY
--   REGISTER      {registration_number, registered_on?}           SUBMITTED/TEMPORARY -> REGISTERED
--   TR_HANDED     {note?}  temporary registration only: the customer registers in their state -> COMPLETED
--   CORRECT       {registration_number, reason}  RTO Manager fixes a number typed wrong
create or replace function public.rto_vahan_step(
  target_case_id uuid, expected_version bigint, target_action text, target_data jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.manage');
  case_row public.rto_cases%rowtype;
  data jsonb := coalesce(target_data, '{}'::jsonb);
  blockers text[];
  car jsonb;
  next_status text;
  note text;
  number_value text;
  application text;
  on_date date;
  on_at timestamptz;
  tr_days integer;
  booking_number text;
  previous_status text;
begin
  if target_action not in ('SUBMIT', 'QUERY', 'RESUBMIT', 'TEMPORARY', 'REGISTER', 'TR_HANDED', 'CORRECT')
     or jsonb_typeof(data) <> 'object' then
    raise exception using errcode = '22023', message = 'INVALID_RTO_ACTION';
  end if;
  case_row := app_private.lock_rto_case(target_case_id, expected_version, organization);
  if case_row.status = 'CANCELLED' then
    raise exception using errcode = '23514', message = 'RTO_CASE_CLOSED';
  end if;
  booking_number := app_private.rto_booking_number(case_row);
  begin
    on_date := coalesce(nullif(coalesce(data ->> 'submitted_on', data ->> 'registered_on', data ->> 'issued_on'), '')::date, current_date);
  exception
    when invalid_datetime_format or invalid_text_representation then
      raise exception using errcode = '22023', message = 'INVALID_RTO_DATE';
  end;
  if on_date > current_date or on_date < current_date - 120 then
    raise exception using errcode = '22023', message = 'INVALID_RTO_DATE';
  end if;
  on_at := case when on_date = current_date then now() else on_date::timestamptz end;
  previous_status := case_row.status;

  if target_action = 'SUBMIT' then
    if case_row.status not in ('DOCUMENTS', 'TEMPORARY') then
      raise exception using errcode = '23514', message = 'RTO_STEP_NOT_ALLOWED';
    end if;
    application := nullif(btrim(coalesce(data ->> 'application_number', '')), '');
    if application is null or char_length(application) not between 3 and 60 then
      raise exception using errcode = '22023', message = 'RTO_APPLICATION_NUMBER_REQUIRED';
    end if;
    -- The same checks the case sheet shows, each with its own code.
    car := app_private.insurance_booking_car(case_row.booking_id);
    if coalesce(car ->> 'chassis_number', '') = '' then
      raise exception using errcode = '23514', message = 'RTO_CAR_NOT_ALLOCATED';
    end if;
    if not app_private.booking_insured(case_row.booking_id) then
      raise exception using errcode = '23514', message = 'RTO_NEEDS_INSURANCE';
    end if;
    if exists (select 1 from public.rto_case_documents where rto_case_id = case_row.id and superseded_at is null
               and required and status in ('MISSING', 'REJECTED')) then
      raise exception using errcode = '23514', message = 'RTO_DOCUMENTS_INCOMPLETE';
    end if;
    if case_row.tax_paid_at is null then
      raise exception using errcode = '23514', message = 'RTO_TAX_NOT_PAID';
    end if;
    if case_row.rto_office_id is null then
      raise exception using errcode = '23514', message = 'RTO_OFFICE_REQUIRED';
    end if;
    update public.rto_cases set status = 'SUBMITTED', application_number = application,
      submitted_at = greatest(on_at, created_at),
      chassis_number = car ->> 'chassis_number', engine_number = car ->> 'engine_number',
      hypothecation_bank = coalesce(hypothecation_bank, app_private.rto_loan_bank(booking_id)),
      due_at = now() + make_interval(days => coalesce((select vahan_alert_days from public.rto_settings
                                                         where organization_id = organization), 3)),
      version = version + 1, updated_at = now()
    where id = case_row.id;
    next_status := 'SUBMITTED';
    note := 'Application ' || application;
    perform app_private.rto_customer_step(case_row, 'SUBMITTED', 'Registration applied on Vahan',
      'Application ' || application || ' for ' || booking_number || ' is with the RTO.', true);
  elsif target_action = 'QUERY' then
    if case_row.status <> 'SUBMITTED' then
      raise exception using errcode = '23514', message = 'RTO_STEP_NOT_ALLOWED';
    end if;
    note := nullif(btrim(coalesce(data ->> 'reason', '')), '');
    if note is null or char_length(note) not between 3 and 500 then
      raise exception using errcode = '22023', message = 'RTO_REASON_REQUIRED';
    end if;
    update public.rto_cases set status = 'QUERY_RAISED', query_count = query_count + 1, query_reason = note,
      query_raised_at = now(), due_at = now() + interval '1 day', version = version + 1, updated_at = now()
    where id = case_row.id;
    next_status := 'QUERY_RAISED';
    perform app_private.rto_customer_step(case_row, 'QUERY', 'RTO raised a query',
      'The RTO asked about ' || booking_number || ': ' || note || '.', true);
  elsif target_action = 'RESUBMIT' then
    if case_row.status <> 'QUERY_RAISED' then
      raise exception using errcode = '23514', message = 'RTO_STEP_NOT_ALLOWED';
    end if;
    if exists (select 1 from public.rto_case_documents where rto_case_id = case_row.id and superseded_at is null
               and required and status in ('MISSING', 'REJECTED')) then
      raise exception using errcode = '23514', message = 'RTO_DOCUMENTS_INCOMPLETE';
    end if;
    note := nullif(btrim(coalesce(data ->> 'note', '')), '');
    update public.rto_cases set status = 'SUBMITTED', submitted_at = now(),
      due_at = now() + make_interval(days => coalesce((select vahan_alert_days from public.rto_settings
                                                         where organization_id = organization), 3)),
      version = version + 1, updated_at = now()
    where id = case_row.id;
    next_status := 'SUBMITTED';
    note := coalesce(note, 'Answered: ' || case_row.query_reason);
  elsif target_action = 'TEMPORARY' then
    if case_row.status not in ('DOCUMENTS', 'SUBMITTED', 'QUERY_RAISED') then
      raise exception using errcode = '23514', message = 'RTO_STEP_NOT_ALLOWED';
    end if;
    number_value := nullif(upper(regexp_replace(coalesce(data ->> 'tr_number', ''), '\s', '', 'g')), '');
    if number_value is null or char_length(number_value) not between 4 and 30 then
      raise exception using errcode = '22023', message = 'RTO_TR_NUMBER_REQUIRED';
    end if;
    car := app_private.insurance_booking_car(case_row.booking_id);
    if coalesce(car ->> 'chassis_number', '') = '' then
      raise exception using errcode = '23514', message = 'RTO_CAR_NOT_ALLOCATED';
    end if;
    if not app_private.booking_insured(case_row.booking_id) then
      raise exception using errcode = '23514', message = 'RTO_NEEDS_INSURANCE';
    end if;
    select tr_validity_days into tr_days from public.rto_settings where organization_id = organization;
    update public.rto_cases set status = 'TEMPORARY', tr_number = number_value, tr_issued_at = on_at,
      tr_valid_until = coalesce(nullif(data ->> 'valid_until', '')::date, on_date + coalesce(tr_days, 30)),
      chassis_number = car ->> 'chassis_number', engine_number = car ->> 'engine_number',
      version = version + 1, updated_at = now()
    where id = case_row.id
    returning * into case_row;
    if case_row.tr_valid_until < current_date or case_row.tr_valid_until > on_date + 180 then
      raise exception using errcode = '22023', message = 'INVALID_RTO_DATE';
    end if;
    next_status := 'TEMPORARY';
    note := 'Temporary ' || number_value || ' till ' || to_char(case_row.tr_valid_until, 'DD Mon YYYY');
    perform app_private.rto_customer_step(case_row, 'TEMPORARY', 'Temporary registration issued',
      'Temporary registration ' || number_value || ' for ' || booking_number || ', valid till '
        || to_char(case_row.tr_valid_until, 'DD Mon YYYY') || '. The car can be delivered.', true);
  elsif target_action in ('REGISTER', 'CORRECT') then
    if target_action = 'REGISTER' and not (case_row.status = 'SUBMITTED'
         or (case_row.status = 'TEMPORARY' and case_row.application_number is not null)) then
      raise exception using errcode = '23514', message = 'RTO_STEP_NOT_ALLOWED';
    end if;
    if target_action = 'CORRECT' then
      if not app_private.is_rto_lead(organization) then
        raise exception using errcode = '42501', message = 'RTO_LEAD_REQUIRED';
      end if;
      if case_row.status not in ('REGISTERED', 'COMPLETED') then
        raise exception using errcode = '23514', message = 'RTO_STEP_NOT_ALLOWED';
      end if;
      note := nullif(btrim(coalesce(data ->> 'reason', '')), '');
      if note is null or char_length(note) < 3 then
        raise exception using errcode = '22023', message = 'RTO_REASON_REQUIRED';
      end if;
    end if;
    number_value := app_private.rto_normalize_number(data ->> 'registration_number');
    if number_value is null then
      raise exception using errcode = '22023', message = 'RTO_REGISTRATION_NUMBER_INVALID';
    end if;
    if exists (select 1 from public.rto_cases other_row
               where other_row.organization_id = organization and other_row.id <> case_row.id
                 and other_row.deleted_at is null and other_row.status <> 'CANCELLED'
                 and upper(replace(other_row.registration_number, ' ', '')) = number_value) then
      raise exception using errcode = '23505', message = 'RTO_REGISTRATION_NUMBER_TAKEN';
    end if;
    if target_action = 'REGISTER' then
      update public.rto_cases set status = 'REGISTERED', registration_number = number_value,
        registered_at = greatest(on_at, coalesce(submitted_at, created_at)),
        due_at = now() + make_interval(days => coalesce((select plate_alert_days from public.rto_settings
                                                           where organization_id = organization), 7)),
        version = version + 1, updated_at = now()
      where id = case_row.id;
      next_status := 'REGISTERED';
      note := 'Number ' || number_value;
      perform app_private.rto_customer_step(case_row, 'REGISTERED', 'Registration number allotted',
        number_value || ' is allotted for ' || booking_number || '. The car can be delivered.', true);
      perform app_private.notify_rto(case_row,
        array(select app_private.rto_desk_users(case_row.organization_id, case_row.branch_id, true)),
        'registered', 'Number allotted: ' || number_value, 'RTO-' || booking_number || ' is registered.',
        'registered:' || case_row.id);
    else
      update public.rto_cases set registration_number = number_value, version = version + 1, updated_at = now()
      where id = case_row.id;
      next_status := case_row.status;
      note := case_row.registration_number || ' → ' || number_value || ': ' || note;
    end if;
  else
    if case_row.status <> 'TEMPORARY' or case_row.registration_type <> 'TEMPORARY' then
      raise exception using errcode = '23514', message = 'RTO_STEP_NOT_ALLOWED';
    end if;
    note := coalesce(nullif(btrim(coalesce(data ->> 'note', '')), ''), 'Customer registers the car in their state');
    update public.rto_cases set status = 'COMPLETED', completed_at = now(), next_followup_at = null,
      version = version + 1, updated_at = now()
    where id = case_row.id;
    next_status := 'COMPLETED';
  end if;

  perform app_private.log_rto_event(case_row, case target_action
      when 'SUBMIT' then 'submitted' when 'QUERY' then 'query_raised' when 'RESUBMIT' then 'resubmitted'
      when 'TEMPORARY' then 'temporary_issued' when 'REGISTER' then 'registered'
      when 'TR_HANDED' then 'completed' else 'number_corrected' end,
    previous_status, next_status, note, data - 'reason' - 'note');
  perform app_private.rto_audit(case_row, 'vahan_' || lower(target_action), data);
  return app_private.rto_case_result(case_row.id);
end;
$$;
revoke all on function public.rto_vahan_step(uuid, bigint, text, jsonb) from public, anon;
grant execute on function public.rto_vahan_step(uuid, bigint, text, jsonb) to authenticated;

-- ------------------------------------------------------------------ number plate and RC
--   PLATE_ORDERED   {vendor?, order_number?, on?}
--   PLATE_RECEIVED  {on?}
--   PLATE_FITTED    {on?, photo_file_id?}       (photo only for one case)
--   FITMENT_UPLOADED {on?}                      fitment report uploaded on Vahan
--   RC_DISPATCHED   {on?, tracking?, sent_direct?}
--   RC_RECEIVED     {on?}
--   RC_HANDED       {on?, handed_to?, ack_file_id?}
-- Earlier steps left blank are filled with the same date (a plate fitted was ordered and received).
-- Works on one case (expected_version checked) or many (each skipped if not workable).
create or replace function public.update_rto_plate_rc(
  target_case_ids uuid[], target_action text, target_data jsonb default '{}'::jsonb, expected_version bigint default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.manage');
  lead boolean := app_private.is_rto_lead(organization);
  data jsonb := coalesce(target_data, '{}'::jsonb);
  target uuid;
  case_row public.rto_cases%rowtype;
  on_at timestamptz;
  file_id uuid;
  done integer := 0;
  skipped integer := 0;
  completed integer := 0;
  single boolean;
begin
  if target_action not in ('PLATE_ORDERED', 'PLATE_RECEIVED', 'PLATE_FITTED', 'FITMENT_UPLOADED',
                           'RC_DISPATCHED', 'RC_RECEIVED', 'RC_HANDED')
     or target_case_ids is null or cardinality(target_case_ids) = 0 or cardinality(target_case_ids) > 100
     or jsonb_typeof(data) <> 'object'
     or char_length(coalesce(data ->> 'vendor', '')) > 120 or char_length(coalesce(data ->> 'order_number', '')) > 80
     or char_length(coalesce(data ->> 'tracking', '')) > 120 or char_length(coalesce(data ->> 'handed_to', '')) > 160 then
    raise exception using errcode = '22023', message = 'INVALID_RTO_ACTION';
  end if;
  single := cardinality(target_case_ids) = 1;
  begin
    on_at := coalesce(nullif(data ->> 'on', '')::date, current_date)::timestamptz;
    file_id := nullif(coalesce(data ->> 'photo_file_id', data ->> 'ack_file_id'), '')::uuid;
  exception
    when invalid_datetime_format or invalid_text_representation then
      raise exception using errcode = '22023', message = 'INVALID_RTO_DATE';
  end;
  if on_at::date > current_date or on_at::date < current_date - 365 or (file_id is not null and not single) then
    raise exception using errcode = '22023', message = 'INVALID_RTO_DATE';
  end if;
  if (current_date = on_at::date) then
    on_at := now();
  end if;

  foreach target in array target_case_ids loop
    if single then
      case_row := app_private.lock_rto_case(target, expected_version, organization);
      if case_row.status <> 'REGISTERED' then
        raise exception using errcode = '23514', message = 'RTO_NOT_REGISTERED';
      end if;
      perform app_private.require_rto_file(case_row, file_id);
    else
      select * into case_row from public.rto_cases
      where id = target and organization_id = organization and deleted_at is null for update;
      if not found or not app_private.can_access_branch(organization, case_row.branch_id)
         or case_row.status <> 'REGISTERED'
         or not (lead or case_row.assigned_user_id = auth.uid()) then
        skipped := skipped + 1;
        continue;
      end if;
    end if;

    update public.rto_cases set
      plate_vendor = case when target_action = 'PLATE_ORDERED' then coalesce(nullif(btrim(data ->> 'vendor'), ''), plate_vendor) else plate_vendor end,
      plate_order_number = case when target_action = 'PLATE_ORDERED' then coalesce(nullif(btrim(data ->> 'order_number'), ''), plate_order_number) else plate_order_number end,
      plate_ordered_at = case when target_action in ('PLATE_ORDERED', 'PLATE_RECEIVED', 'PLATE_FITTED', 'FITMENT_UPLOADED')
                              then coalesce(case when target_action = 'PLATE_ORDERED' then on_at end, plate_ordered_at, on_at) else plate_ordered_at end,
      plate_received_at = case when target_action in ('PLATE_RECEIVED', 'PLATE_FITTED', 'FITMENT_UPLOADED')
                               then coalesce(case when target_action = 'PLATE_RECEIVED' then on_at end, plate_received_at, on_at) else plate_received_at end,
      plate_fitted_at = case when target_action in ('PLATE_FITTED', 'FITMENT_UPLOADED')
                             then coalesce(case when target_action = 'PLATE_FITTED' then on_at end, plate_fitted_at, on_at) else plate_fitted_at end,
      plate_photo_file_id = case when target_action = 'PLATE_FITTED' then coalesce(file_id, plate_photo_file_id) else plate_photo_file_id end,
      plate_fitment_uploaded_at = case when target_action = 'FITMENT_UPLOADED' then on_at else plate_fitment_uploaded_at end,
      rc_dispatched_at = case when target_action = 'RC_DISPATCHED' then on_at else rc_dispatched_at end,
      rc_tracking = case when target_action = 'RC_DISPATCHED' then coalesce(nullif(btrim(data ->> 'tracking'), ''), rc_tracking) else rc_tracking end,
      rc_sent_direct = case when target_action = 'RC_DISPATCHED' then coalesce((data ->> 'sent_direct')::boolean, false) else rc_sent_direct end,
      rc_received_at = case when target_action in ('RC_RECEIVED', 'RC_HANDED')
                            then coalesce(case when target_action = 'RC_RECEIVED' then on_at end, rc_received_at, on_at) else rc_received_at end,
      rc_handed_at = case when target_action = 'RC_HANDED' then on_at else rc_handed_at end,
      rc_handed_to = case when target_action = 'RC_HANDED' then coalesce(nullif(btrim(data ->> 'handed_to'), ''), rc_handed_to) else rc_handed_to end,
      rc_ack_file_id = case when target_action = 'RC_HANDED' then coalesce(file_id, rc_ack_file_id) else rc_ack_file_id end,
      version = version + 1, updated_at = now()
    where id = case_row.id;

    perform app_private.log_rto_event(case_row, lower(target_action), case_row.status, case_row.status,
      concat_ws(' · ', nullif(btrim(data ->> 'vendor'), ''), nullif(btrim(data ->> 'order_number'), ''),
        nullif(btrim(data ->> 'tracking'), ''), nullif(btrim(data ->> 'handed_to'), ''),
        case when not single then 'with ' || (cardinality(target_case_ids) - 1) || ' more' end),
      data - 'photo_file_id' - 'ack_file_id');
    if target_action = 'RC_RECEIVED' then
      perform app_private.rto_customer_step(case_row, 'RC_READY', 'RC card ready to hand over',
        'The RC card for ' || case_row.registration_number || ' is at the showroom.', true);
    elsif target_action = 'RC_HANDED' then
      perform app_private.rto_customer_step(case_row, 'RC_HANDED', 'RC card handed over',
        'RC card for ' || case_row.registration_number || ' given to '
          || coalesce(nullif(btrim(data ->> 'handed_to'), ''), 'the customer') || '.', false);
    end if;
    perform app_private.rto_audit(case_row, 'plate_rc_' || lower(target_action), data);
    done := done + 1;
    if app_private.rto_complete_if_done(case_row.id) then
      completed := completed + 1;
    end if;
  end loop;
  return jsonb_build_object('done', done, 'skipped', skipped, 'completed', completed)
    || case when single then app_private.rto_case_result(target_case_ids[1]) else '{}'::jsonb end;
end;
$$;
revoke all on function public.update_rto_plate_rc(uuid[], text, jsonb, bigint) from public, anon;
grant execute on function public.update_rto_plate_rc(uuid[], text, jsonb, bigint) to authenticated;

-- ------------------------------------------------------------------ close
create or replace function public.close_rto_case(target_case_id uuid, expected_version bigint, target_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.manage');
  case_row public.rto_cases%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
begin
  if reason is null or char_length(reason) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'RTO_REASON_REQUIRED';
  end if;
  case_row := app_private.lock_rto_case(target_case_id, expected_version, organization);
  perform app_private.require_rto_case_open(case_row);
  if case_row.status in ('TEMPORARY', 'REGISTERED') and not app_private.is_rto_lead(organization) then
    raise exception using errcode = '42501', message = 'RTO_LEAD_REQUIRED';
  end if;
  update public.rto_cases set status = 'CANCELLED', close_reason = reason, closed_at = now(),
    closed_by = auth.uid(), next_followup_at = null, version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_rto_event(case_row, 'cancelled', case_row.status, 'CANCELLED', reason);
  perform app_private.rto_audit(case_row, 'cancelled', jsonb_build_object('reason', reason,
    'was_registered', case_row.status in ('TEMPORARY', 'REGISTERED')));
  perform app_private.rto_customer_step(case_row, 'CANCELLED', 'RTO case closed', reason, true);
  return app_private.rto_case_result(case_row.id);
end;
$$;
revoke all on function public.close_rto_case(uuid, bigint, text) from public, anon;
grant execute on function public.close_rto_case(uuid, bigint, text) to authenticated;

-- What the customer was sent (by hand, or as a preview to copy). The text is built here so the
-- desk sends the same wording every time.
create or replace function public.log_rto_customer_message(
  target_case_id uuid, target_kind text, target_channel text, target_mode text, target_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.manage');
  case_row public.rto_cases%rowtype;
  booking_row public.bookings%rowtype;
  customer_name text;
  message text;
begin
  if target_kind not in ('DOCUMENTS', 'NUMBER', 'RC_READY') or target_channel not in ('WHATSAPP', 'SMS', 'EMAIL', 'CALL', 'OTHER')
     or target_mode not in ('MANUAL', 'PREVIEW') or char_length(coalesce(target_note, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_RTO_MESSAGE';
  end if;
  case_row := app_private.lock_rto_case(target_case_id, null, organization);
  select * into booking_row from public.bookings where id = case_row.booking_id;
  select full_name into customer_name from public.customers where id = case_row.customer_id;
  if target_kind = 'DOCUMENTS' then
    message := 'Hello ' || customer_name || ', to register your car (booking ' || booking_row.booking_number || ') please share: '
      || coalesce((select string_agg(document_type
                     || case when status = 'REJECTED' then ' — again, ' || coalesce(reject_reason, 'not clear') else '' end,
                     '; ' order by sort_order)
                   from public.rto_case_documents
                   where rto_case_id = case_row.id and superseded_at is null and required
                     and status in ('MISSING', 'REJECTED') and auto_source is null), 'nothing more — all papers are in')
      || '. Thank you.';
  elsif target_kind = 'NUMBER' then
    if case_row.status not in ('REGISTERED', 'COMPLETED', 'TEMPORARY') then
      raise exception using errcode = '23514', message = 'RTO_NOT_REGISTERED';
    end if;
    message := 'Hello ' || customer_name || ', your car is registered: '
      || case when case_row.registration_number is not null then 'number ' || case_row.registration_number
              else 'temporary registration ' || case_row.tr_number || ', valid till ' || to_char(case_row.tr_valid_until, 'DD Mon YYYY') end
      || '. Thank you.';
  else
    if case_row.rc_received_at is null then
      raise exception using errcode = '23514', message = 'RTO_RC_NOT_RECEIVED';
    end if;
    message := 'Hello ' || customer_name || ', the RC card for your car ' || case_row.registration_number
      || ' is ready at the showroom. Please collect it with an ID proof. Thank you.';
  end if;
  if target_mode = 'PREVIEW' then
    return jsonb_build_object('message', message);
  end if;
  insert into public.rto_case_events (organization_id, rto_case_id, event, from_status, to_status, actor_id, note, metadata)
  values (organization, case_row.id, 'customer_' || lower(target_kind) || '_sent', case_row.status, case_row.status,
    auth.uid(), initcap(lower(target_channel)) || ' (sent by hand)' || coalesce(' · ' || nullif(btrim(target_note), ''), ''),
    jsonb_build_object('channel', target_channel, 'mode', 'MANUAL', 'message', message));
  update public.rto_cases set last_activity_at = now() where id = case_row.id;
  insert into public.activities (organization_id, customer_id, lead_id, activity_type, actor_id, metadata)
  values (organization, case_row.customer_id, booking_row.lead_id, 'COMMUNICATION_MARKED', auth.uid(),
    jsonb_build_object('channel', target_channel, 'mode', 'MANUAL', 'rto_case_id', case_row.id,
      'title', case target_kind when 'DOCUMENTS' then 'RTO papers requested'
                                when 'NUMBER' then 'Registration number sent' else 'RC card ready sent' end,
      'detail', message));
  perform app_private.rto_audit(case_row, 'customer_' || lower(target_kind) || '_sent',
    jsonb_build_object('channel', target_channel, 'mode', 'MANUAL'));
  return jsonb_build_object('message', message, 'logged', true) || app_private.rto_case_result(case_row.id);
end;
$$;
revoke all on function public.log_rto_customer_message(uuid, text, text, text, text) from public, anon;
grant execute on function public.log_rto_customer_message(uuid, text, text, text, text) to authenticated;

-- ------------------------------------------------------------------ desk setup (RTO Manager)
create or replace function public.save_rto_office(target_office_id uuid, expected_version bigint, target_office jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.manage');
  office jsonb := coalesce(target_office, '{}'::jsonb);
  office_row public.rto_offices%rowtype;
  branch_list uuid[];
  saved uuid;
begin
  if not app_private.is_rto_lead(organization) then
    raise exception using errcode = '42501', message = 'RTO_LEAD_REQUIRED';
  end if;
  begin
    branch_list := case when office ? 'branch_ids'
                        then array(select jsonb_array_elements_text(office -> 'branch_ids')::uuid) end;
  exception
    when invalid_text_representation then
      raise exception using errcode = '22023', message = 'INVALID_RTO_OFFICE';
  end;
  if branch_list is not null and exists (select 1 from unnest(branch_list) b
      where not exists (select 1 from public.branches branch_row where branch_row.id = b
                          and branch_row.organization_id = organization and branch_row.deleted_at is null)) then
    raise exception using errcode = '22023', message = 'INVALID_RTO_OFFICE';
  end if;
  begin
    if target_office_id is null then
      insert into public.rto_offices (organization_id, state_code, code, name, address, contact_phone, contact_email,
        branch_ids, notes, created_by)
      values (organization, upper(btrim(office ->> 'state_code')), upper(btrim(office ->> 'code')), btrim(office ->> 'name'),
        nullif(btrim(office ->> 'address'), ''), nullif(btrim(office ->> 'contact_phone'), ''),
        nullif(btrim(office ->> 'contact_email'), ''), coalesce(branch_list, '{}'), nullif(btrim(office ->> 'notes'), ''),
        auth.uid())
      returning id into saved;
    else
      select * into office_row from public.rto_offices
      where id = target_office_id and organization_id = organization and deleted_at is null for update;
      if not found then
        raise exception using errcode = 'P0002', message = 'RTO_OFFICE_NOT_FOUND';
      end if;
      if office_row.version <> expected_version then
        raise exception using errcode = 'PT409', message = 'RTO_OFFICE_VERSION_CONFLICT';
      end if;
      update public.rto_offices set
        state_code = coalesce(upper(nullif(btrim(office ->> 'state_code'), '')), state_code),
        code = coalesce(upper(nullif(btrim(office ->> 'code'), '')), code),
        name = coalesce(nullif(btrim(office ->> 'name'), ''), name),
        address = case when office ? 'address' then nullif(btrim(office ->> 'address'), '') else address end,
        contact_phone = case when office ? 'contact_phone' then nullif(btrim(office ->> 'contact_phone'), '') else contact_phone end,
        contact_email = case when office ? 'contact_email' then nullif(btrim(office ->> 'contact_email'), '') else contact_email end,
        notes = case when office ? 'notes' then nullif(btrim(office ->> 'notes'), '') else notes end,
        branch_ids = coalesce(branch_list, branch_ids),
        active = coalesce((office ->> 'active')::boolean, active),
        version = version + 1, updated_at = now()
      where id = office_row.id;
      saved := office_row.id;
    end if;
  exception
    when unique_violation then
      raise exception using errcode = '23505', message = 'RTO_OFFICE_EXISTS';
    when check_violation or not_null_violation or invalid_text_representation then
      raise exception using errcode = '22023', message = 'INVALID_RTO_OFFICE';
  end;
  -- Open cases of the branches it serves that had no office get this one.
  update public.rto_cases case_row set rto_office_id = saved, version = version + 1, updated_at = now()
  where case_row.organization_id = organization and case_row.rto_office_id is null and case_row.deleted_at is null
    and case_row.status in ('DOCUMENTS', 'QUERY_RAISED')
    and case_row.branch_id = any(coalesce(branch_list, '{}'));
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'rto_office.saved', 'rto_office', saved::text, office);
  return jsonb_build_object('id', saved);
end;
$$;
revoke all on function public.save_rto_office(uuid, bigint, jsonb) from public, anon;
grant execute on function public.save_rto_office(uuid, bigint, jsonb) to authenticated;

create or replace function public.save_rto_document_type(
  target_type_id uuid, expected_version bigint, target_doc_group text, target_name text,
  target_required boolean, target_sort_order integer, target_active boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.manage');
  type_row public.rto_document_types%rowtype;
  saved uuid;
begin
  if not app_private.is_rto_lead(organization) then
    raise exception using errcode = '42501', message = 'RTO_LEAD_REQUIRED';
  end if;
  if target_doc_group not in ('INDIVIDUAL', 'COMPANY', 'LOAN', 'BH', 'TEMPORARY', 'CHOICE_NUMBER')
     or char_length(btrim(coalesce(target_name, ''))) not between 2 and 120
     or coalesce(target_sort_order, 100) not between 0 and 10000 then
    raise exception using errcode = '22023', message = 'INVALID_RTO_DOCUMENT';
  end if;
  begin
    if target_type_id is null then
      insert into public.rto_document_types (organization_id, doc_group, name, required, sort_order, active)
      values (organization, target_doc_group, btrim(target_name), coalesce(target_required, true),
        coalesce(target_sort_order, 100), coalesce(target_active, true))
      returning id into saved;
    else
      select * into type_row from public.rto_document_types
      where id = target_type_id and organization_id = organization for update;
      if not found then
        raise exception using errcode = 'P0002', message = 'RTO_DOCUMENT_TYPE_NOT_FOUND';
      end if;
      if type_row.version <> expected_version then
        raise exception using errcode = 'PT409', message = 'RTO_DOCUMENT_TYPE_VERSION_CONFLICT';
      end if;
      update public.rto_document_types set doc_group = target_doc_group, name = btrim(target_name),
        required = coalesce(target_required, required), sort_order = coalesce(target_sort_order, sort_order),
        active = coalesce(target_active, active), version = version + 1, updated_at = now()
      where id = type_row.id;
      saved := type_row.id;
    end if;
  exception
    when unique_violation then
      raise exception using errcode = '23505', message = 'RTO_DOCUMENT_EXISTS';
  end;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'rto_document_type.saved', 'rto_document_type', saved::text,
    jsonb_build_object('doc_group', target_doc_group, 'name', target_name, 'required', target_required,
      'active', target_active));
  return jsonb_build_object('id', saved);
end;
$$;
revoke all on function public.save_rto_document_type(uuid, bigint, text, text, boolean, integer, boolean) from public, anon;
grant execute on function public.save_rto_document_type(uuid, bigint, text, text, boolean, integer, boolean) to authenticated;

create or replace function public.save_rto_fee_rate(target_rate_id uuid, expected_version bigint, target_rate jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.manage');
  rate jsonb := coalesce(target_rate, '{}'::jsonb);
  rate_row public.rto_fee_rates%rowtype;
  saved uuid;
begin
  if not app_private.is_rto_lead(organization) then
    raise exception using errcode = '42501', message = 'RTO_LEAD_REQUIRED';
  end if;
  begin
    if target_rate_id is null then
      insert into public.rto_fee_rates (organization_id, fee_code, name, state_code, fuel, price_from, price_to,
        percent, amount, sort_order)
      values (organization, rate ->> 'fee_code', btrim(rate ->> 'name'), nullif(upper(btrim(rate ->> 'state_code')), ''),
        nullif(rate ->> 'fuel', ''), coalesce(nullif(rate ->> 'price_from', '')::numeric, 0),
        nullif(rate ->> 'price_to', '')::numeric, nullif(rate ->> 'percent', '')::numeric,
        nullif(rate ->> 'amount', '')::numeric, coalesce(nullif(rate ->> 'sort_order', '')::integer, 200))
      returning id into saved;
    else
      select * into rate_row from public.rto_fee_rates
      where id = target_rate_id and organization_id = organization for update;
      if not found then
        raise exception using errcode = 'P0002', message = 'RTO_FEE_RATE_NOT_FOUND';
      end if;
      if rate_row.version <> expected_version then
        raise exception using errcode = 'PT409', message = 'RTO_FEE_RATE_VERSION_CONFLICT';
      end if;
      update public.rto_fee_rates set
        name = coalesce(nullif(btrim(rate ->> 'name'), ''), name),
        state_code = case when rate ? 'state_code' then nullif(upper(btrim(rate ->> 'state_code')), '') else state_code end,
        fuel = case when rate ? 'fuel' then nullif(rate ->> 'fuel', '') else fuel end,
        price_from = case when rate ? 'price_from' then coalesce(nullif(rate ->> 'price_from', '')::numeric, 0) else price_from end,
        price_to = case when rate ? 'price_to' then nullif(rate ->> 'price_to', '')::numeric else price_to end,
        percent = case when rate ? 'percent' then nullif(rate ->> 'percent', '')::numeric else percent end,
        amount = case when rate ? 'amount' then nullif(rate ->> 'amount', '')::numeric else amount end,
        sort_order = coalesce(nullif(rate ->> 'sort_order', '')::integer, sort_order),
        active = coalesce((rate ->> 'active')::boolean, active),
        version = version + 1, updated_at = now()
      where id = rate_row.id;
      saved := rate_row.id;
    end if;
  exception
    when check_violation or not_null_violation or invalid_text_representation or numeric_value_out_of_range then
      raise exception using errcode = '22023', message = 'INVALID_RTO_FEE_RATE';
  end;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'rto_fee_rate.saved', 'rto_fee_rate', saved::text, rate);
  return jsonb_build_object('id', saved);
end;
$$;
revoke all on function public.save_rto_fee_rate(uuid, bigint, jsonb) from public, anon;
grant execute on function public.save_rto_fee_rate(uuid, bigint, jsonb) to authenticated;

create or replace function public.save_rto_settings(expected_version bigint, target_settings jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.manage');
  settings_row public.rto_settings%rowtype;
begin
  if not app_private.is_rto_lead(organization) then
    raise exception using errcode = '42501', message = 'RTO_LEAD_REQUIRED';
  end if;
  perform app_private.ensure_rto_defaults(organization);
  select * into settings_row from public.rto_settings where organization_id = organization for update;
  if settings_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'RTO_SETTINGS_VERSION_CONFLICT';
  end if;
  begin
    update public.rto_settings set
      tr_validity_days = coalesce((nullif(target_settings ->> 'tr_validity_days', ''))::integer, tr_validity_days),
      choice_validity_days = coalesce((nullif(target_settings ->> 'choice_validity_days', ''))::integer, choice_validity_days),
      vahan_alert_days = coalesce((nullif(target_settings ->> 'vahan_alert_days', ''))::integer, vahan_alert_days),
      plate_alert_days = coalesce((nullif(target_settings ->> 'plate_alert_days', ''))::integer, plate_alert_days),
      version = version + 1, updated_by = auth.uid(), updated_at = now()
    where organization_id = organization;
  exception
    when check_violation or invalid_text_representation then
      raise exception using errcode = '22023', message = 'INVALID_RTO_SETTINGS';
  end;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'rto_settings.updated', 'organization', organization::text, target_settings);
  return jsonb_build_object('version', (select version from public.rto_settings where organization_id = organization));
end;
$$;
revoke all on function public.save_rto_settings(bigint, jsonb) from public, anon;
grant execute on function public.save_rto_settings(bigint, jsonb) to authenticated;
