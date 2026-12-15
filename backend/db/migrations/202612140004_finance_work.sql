-- Finance desk work (owner plan 2026-12-14). Every change goes through these functions:
-- finance.manage, the case's branch, and -- for anyone below Finance Manager -- the case must be
-- theirs. A stale version is refused with PT409. Each change is written to the case timeline and
-- audit_logs; the steps a customer cares about also reach the Customer 360 timeline and the
-- booking's Sales Consultant.
--
--   update_finance_case_work   take / release / assign / note / follow-up / priority / reopen
--   assign_finance_cases       bulk assign (Finance Manager)
--   update_finance_loan        applicant, co-applicant, eligibility and loan figures
--   set_finance_document       attach / seen in person / verify / reject / reset / waive
--   add_finance_document       an extra document a lender asked for
--   save_finance_application   apply to a lender (several per case) or edit an application
--   update_finance_application under review / query / query answered / approve / reject / withdraw
--   choose_finance_application the offer the customer takes -> case Approved
--   record_finance_do          the bank's Delivery Order -> DO received (finance cleared)
--   record_finance_disbursement money paid -> Disbursed, posts the booking payment
--   record_finance_payout      payout from the lender (Finance Manager)
--   close_finance_case         rejected / cancelled, always with a reason
--   log_finance_customer_message documents list or offer comparison sent to the customer

-- ------------------------------------------------------------------ shared
create or replace function app_private.lock_finance_case(
  target_case_id uuid, expected_version bigint, organization uuid, require_owner boolean default true
)
returns public.finance_cases
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.finance_cases%rowtype;
begin
  select * into case_row from public.finance_cases
  where id = target_case_id and organization_id = organization and deleted_at is null for update;
  if not found or not app_private.can_access_branch(organization, case_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'FINANCE_CASE_NOT_FOUND';
  end if;
  if expected_version is not null and case_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'FINANCE_CASE_VERSION_CONFLICT';
  end if;
  if require_owner and not app_private.is_finance_lead(organization)
     and case_row.assigned_user_id is distinct from auth.uid() then
    raise exception using errcode = '42501', message = 'FINANCE_CASE_NOT_YOURS';
  end if;
  return case_row;
end;
$$;
revoke all on function app_private.lock_finance_case(uuid, bigint, uuid, boolean) from public, anon, authenticated;

create or replace function app_private.require_finance_case_open(case_row public.finance_cases)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if case_row.status in ('DISBURSED', 'REJECTED', 'CANCELLED') then
    raise exception using errcode = '23514', message = 'FINANCE_CASE_CLOSED';
  end if;
end;
$$;

create or replace function app_private.finance_audit(
  case_row public.finance_cases, target_action text, target_metadata jsonb, target_request_id uuid default null
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id,
    request_id, metadata)
  values (case_row.organization_id, auth.uid(), 'finance_case.' || target_action, 'finance_case',
    case_row.id::text, case_row.branch_id, target_request_id, coalesce(target_metadata, '{}'::jsonb));
$$;
revoke all on function app_private.finance_audit(public.finance_cases, text, jsonb, uuid) from public, anon, authenticated;

-- A step the customer's history should show, plus a note to the booking's Sales Consultant.
create or replace function app_private.finance_customer_step(
  case_row public.finance_cases, target_stage text, target_title text, target_body text, notify_consultant boolean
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
  values (case_row.organization_id, case_row.customer_id, booking_row.lead_id, 'FINANCE_' || target_stage,
    auth.uid(), jsonb_build_object('finance_case_id', case_row.id, 'booking_id', booking_row.id,
      'booking_number', booking_row.booking_number, 'title', target_title, 'detail', target_body));
  if notify_consultant and booking_row.assigned_user_id is not null then
    insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type,
      resource_id, dedupe_key)
    select case_row.organization_id, booking_row.assigned_user_id, 'finance.' || lower(target_stage), target_title,
      target_body, case when booking_row.lead_id is not null then 'lead' end, booking_row.lead_id,
      'finance:' || case_row.id || ':' || lower(target_stage) || ':' || case_row.version
    from public.profiles profile_row
    where profile_row.id = booking_row.assigned_user_id and profile_row.active and profile_row.deleted_at is null
      and profile_row.id is distinct from auth.uid()
    on conflict do nothing;
  end if;
end;
$$;
revoke all on function app_private.finance_customer_step(public.finance_cases, text, text, text, boolean) from public, anon, authenticated;

-- While the case is with lenders, its status follows the applications.
create or replace function app_private.refresh_finance_case_status(target_case_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.finance_cases%rowtype;
  next_status text;
begin
  select * into case_row from public.finance_cases where id = target_case_id for update;
  if case_row.status not in ('DOCUMENTS_PENDING', 'APPLICATION_SUBMITTED', 'UNDER_REVIEW', 'QUERY_RAISED') then
    return case_row.status;
  end if;
  select case
    when bool_or(status = 'QUERY_RAISED') then 'QUERY_RAISED'
    when bool_or(status = 'UNDER_REVIEW') then 'UNDER_REVIEW'
    when bool_or(status in ('SUBMITTED', 'APPROVED')) then 'APPLICATION_SUBMITTED'
    when count(*) > 0 then 'APPLICATION_SUBMITTED'
    else 'DOCUMENTS_PENDING' end
  into next_status
  from public.finance_applications where finance_case_id = case_row.id;
  if next_status is distinct from case_row.status then
    update public.finance_cases set status = next_status, version = version + 1, updated_at = now()
    where id = case_row.id;
    perform app_private.log_finance_event(case_row, 'status', case_row.status, next_status, null);
  end if;
  return next_status;
end;
$$;
revoke all on function app_private.refresh_finance_case_status(uuid) from public, anon, authenticated;

create or replace function app_private.finance_case_result(target_case_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('id', id, 'status', status, 'version', version, 'assigned_user_id', assigned_user_id)
  from public.finance_cases where id = target_case_id;
$$;
revoke all on function app_private.finance_case_result(uuid) from public, anon, authenticated;

-- ------------------------------------------------------------------ work on the case
create or replace function public.update_finance_case_work(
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
  organization uuid := app_private.finance_actor_org('finance.manage');
  lead boolean := app_private.is_finance_lead(organization);
  case_row public.finance_cases%rowtype;
  note text := nullif(btrim(coalesce(target_note, '')), '');
  event_name text;
  assignee_name text;
begin
  if target_action not in ('TAKE', 'RELEASE', 'ASSIGN', 'NOTE', 'FOLLOWUP', 'PRIORITY', 'REOPEN')
     or char_length(coalesce(note, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_ACTION';
  end if;
  case_row := app_private.lock_finance_case(target_case_id, expected_version, organization,
    target_action in ('NOTE', 'FOLLOWUP', 'PRIORITY'));

  if target_action = 'TAKE' then
    perform app_private.require_finance_case_open(case_row);
    if case_row.assigned_user_id is not null and case_row.assigned_user_id <> auth.uid() then
      raise exception using errcode = 'PT409', message = 'FINANCE_CASE_ALREADY_TAKEN';
    end if;
    update public.finance_cases set assigned_user_id = auth.uid(), claimed_at = now(),
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'taken';
  elsif target_action = 'RELEASE' then
    if case_row.assigned_user_id is distinct from auth.uid() and not lead then
      raise exception using errcode = '42501', message = 'FINANCE_CASE_NOT_YOURS';
    end if;
    perform app_private.require_finance_case_open(case_row);
    update public.finance_cases set assigned_user_id = null, claimed_at = null,
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'released';
  elsif target_action = 'ASSIGN' then
    if not lead then
      raise exception using errcode = '42501', message = 'FINANCE_LEAD_REQUIRED';
    end if;
    perform app_private.require_finance_case_open(case_row);
    if target_assignee is null or not exists (
      select 1 from app_private.finance_desk_users(organization, case_row.branch_id) person where person = target_assignee) then
      raise exception using errcode = '22023', message = 'FINANCE_ASSIGNEE_INVALID';
    end if;
    update public.finance_cases set assigned_user_id = target_assignee, claimed_at = now(),
      version = version + 1, updated_at = now() where id = case_row.id;
    select full_name into assignee_name from public.profiles where id = target_assignee;
    note := coalesce(note || ' · ', '') || 'to ' || assignee_name;
    event_name := 'assigned';
    perform app_private.notify_finance(case_row, array[target_assignee], 'assigned',
      'Finance case assigned to you',
      'FIN-' || (select booking_number from public.bookings where id = case_row.booking_id)
        || ' is now yours' || coalesce(': ' || nullif(btrim(target_note), ''), '.'),
      'assigned:' || (case_row.version + 1));
  elsif target_action = 'FOLLOWUP' then
    if target_followup_at is not null and (target_followup_at < now() - interval '1 day' or target_followup_at > now() + interval '180 days') then
      raise exception using errcode = '22023', message = 'INVALID_FINANCE_FOLLOWUP';
    end if;
    update public.finance_cases set next_followup_at = target_followup_at, followup_note = note,
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := case when target_followup_at is null then 'followup_cleared' else 'followup_set' end;
  elsif target_action = 'PRIORITY' then
    if target_priority not in ('LOW', 'NORMAL', 'HIGH', 'URGENT') then
      raise exception using errcode = '22023', message = 'INVALID_FINANCE_ACTION';
    end if;
    update public.finance_cases set priority = target_priority, version = version + 1, updated_at = now()
    where id = case_row.id;
    event_name := 'priority';
    note := coalesce(note || ' · ', '') || initcap(lower(target_priority));
  elsif target_action = 'REOPEN' then
    if not lead then
      raise exception using errcode = '42501', message = 'FINANCE_LEAD_REQUIRED';
    end if;
    if case_row.status not in ('REJECTED', 'CANCELLED') then
      raise exception using errcode = '23514', message = 'FINANCE_CASE_NOT_CLOSED';
    end if;
    if note is null then
      raise exception using errcode = '22023', message = 'FINANCE_REASON_REQUIRED';
    end if;
    update public.finance_cases set status = 'DOCUMENTS_PENDING', close_reason = null, closed_at = null,
      closed_by = null, version = version + 1, updated_at = now() where id = case_row.id;
    perform app_private.refresh_finance_case_status(case_row.id);
    perform app_private.sync_finance_case_checklist(case_row.id);
    event_name := 'reopened';
  else
    if note is null then
      raise exception using errcode = '22023', message = 'FINANCE_NOTE_REQUIRED';
    end if;
    update public.finance_cases set version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'note';
  end if;

  perform app_private.log_finance_event(case_row, event_name, case_row.status,
    (select status from public.finance_cases where id = case_row.id), note,
    jsonb_build_object('followup_at', target_followup_at, 'assignee', target_assignee));
  perform app_private.finance_audit(case_row, event_name, jsonb_build_object('note', note,
    'assignee', target_assignee, 'followup_at', target_followup_at, 'priority', target_priority));
  return app_private.finance_case_result(case_row.id);
end;
$$;
revoke all on function public.update_finance_case_work(uuid, bigint, text, text, uuid, timestamptz, text) from public, anon;
grant execute on function public.update_finance_case_work(uuid, bigint, text, text, uuid, timestamptz, text) to authenticated;

create or replace function public.assign_finance_cases(target_case_ids uuid[], target_assignee uuid, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  target uuid;
  case_row public.finance_cases%rowtype;
  assigned integer := 0;
  skipped integer := 0;
begin
  if not app_private.is_finance_lead(organization) then
    raise exception using errcode = '42501', message = 'FINANCE_LEAD_REQUIRED';
  end if;
  if target_case_ids is null or cardinality(target_case_ids) = 0 or cardinality(target_case_ids) > 100 then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_ACTION';
  end if;
  foreach target in array target_case_ids loop
    select * into case_row from public.finance_cases
    where id = target and organization_id = organization and deleted_at is null for update;
    if not found or not app_private.can_access_branch(organization, case_row.branch_id)
       or case_row.status in ('DISBURSED', 'REJECTED', 'CANCELLED')
       or not exists (select 1 from app_private.finance_desk_users(organization, case_row.branch_id) person
                      where person = target_assignee) then
      skipped := skipped + 1;
      continue;
    end if;
    perform public.update_finance_case_work(case_row.id, case_row.version, 'ASSIGN', target_note, target_assignee);
    assigned := assigned + 1;
  end loop;
  return jsonb_build_object('assigned', assigned, 'skipped', skipped);
end;
$$;
revoke all on function public.assign_finance_cases(uuid[], uuid, text) from public, anon;
grant execute on function public.assign_finance_cases(uuid[], uuid, text) to authenticated;

-- ------------------------------------------------------------------ loan details
create or replace function public.update_finance_loan(target_case_id uuid, expected_version bigint, target_loan jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  case_row public.finance_cases%rowtype;
  next_row public.finance_cases%rowtype;
  allowed text[] := array['applicant_type', 'has_co_applicant', 'co_applicant_name', 'co_applicant_relation',
    'credit_score', 'monthly_income', 'existing_emi', 'employer_name', 'on_road_price', 'loan_amount',
    'down_payment', 'tenure_months', 'interest_rate', 'emi', 'processing_fee'];
  key text;
begin
  if target_loan is null or jsonb_typeof(target_loan) <> 'object' then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_LOAN';
  end if;
  for key in select jsonb_object_keys(target_loan) loop
    if not key = any(allowed) then
      raise exception using errcode = '22023', message = 'INVALID_FINANCE_LOAN';
    end if;
  end loop;
  case_row := app_private.lock_finance_case(target_case_id, expected_version, organization);
  perform app_private.require_finance_case_open(case_row);

  begin
    update public.finance_cases set
      applicant_type = coalesce(nullif(target_loan ->> 'applicant_type', ''), applicant_type),
      has_co_applicant = coalesce((target_loan ->> 'has_co_applicant')::boolean, has_co_applicant),
      co_applicant_name = case when target_loan ? 'co_applicant_name' then nullif(btrim(target_loan ->> 'co_applicant_name'), '') else co_applicant_name end,
      co_applicant_relation = case when target_loan ? 'co_applicant_relation' then nullif(btrim(target_loan ->> 'co_applicant_relation'), '') else co_applicant_relation end,
      credit_score = case when target_loan ? 'credit_score' then (nullif(target_loan ->> 'credit_score', ''))::integer else credit_score end,
      monthly_income = case when target_loan ? 'monthly_income' then (nullif(target_loan ->> 'monthly_income', ''))::numeric else monthly_income end,
      existing_emi = case when target_loan ? 'existing_emi' then (nullif(target_loan ->> 'existing_emi', ''))::numeric else existing_emi end,
      employer_name = case when target_loan ? 'employer_name' then nullif(btrim(target_loan ->> 'employer_name'), '') else employer_name end,
      on_road_price = case when target_loan ? 'on_road_price' then (nullif(target_loan ->> 'on_road_price', ''))::numeric else on_road_price end,
      loan_amount = case when target_loan ? 'loan_amount' then (nullif(target_loan ->> 'loan_amount', ''))::numeric else loan_amount end,
      down_payment = case when target_loan ? 'down_payment' then (nullif(target_loan ->> 'down_payment', ''))::numeric else down_payment end,
      tenure_months = case when target_loan ? 'tenure_months' then (nullif(target_loan ->> 'tenure_months', ''))::integer else tenure_months end,
      interest_rate = case when target_loan ? 'interest_rate' then (nullif(target_loan ->> 'interest_rate', ''))::numeric else interest_rate end,
      emi = case when target_loan ? 'emi' then (nullif(target_loan ->> 'emi', ''))::numeric else emi end,
      processing_fee = case when target_loan ? 'processing_fee' then (nullif(target_loan ->> 'processing_fee', ''))::numeric else processing_fee end,
      version = version + 1, updated_at = now()
    where id = case_row.id
    returning * into next_row;
  exception
    when invalid_text_representation or check_violation or numeric_value_out_of_range then
      raise exception using errcode = '22023', message = 'INVALID_FINANCE_LOAN';
  end;
  if not next_row.has_co_applicant then
    update public.finance_cases set co_applicant_name = null, co_applicant_relation = null where id = case_row.id;
  end if;
  -- EMI follows the figures unless it was typed in.
  if not target_loan ? 'emi' then
    update public.finance_cases
    set emi = coalesce(app_private.finance_emi(loan_amount, interest_rate, tenure_months), emi)
    where id = case_row.id;
  end if;
  if next_row.applicant_type is distinct from case_row.applicant_type
     or next_row.has_co_applicant is distinct from case_row.has_co_applicant then
    perform app_private.sync_finance_case_checklist(case_row.id);
  end if;
  perform app_private.log_finance_event(case_row, 'loan_updated', case_row.status, case_row.status, null,
    jsonb_build_object('fields', (select jsonb_agg(k) from jsonb_object_keys(target_loan) k)));
  perform app_private.finance_audit(case_row, 'loan_updated', jsonb_build_object('changes', target_loan));
  return app_private.finance_case_result(case_row.id);
end;
$$;
revoke all on function public.update_finance_loan(uuid, bigint, jsonb) from public, anon;
grant execute on function public.update_finance_loan(uuid, bigint, jsonb) to authenticated;

-- ------------------------------------------------------------------ documents
-- Who may attach a file: the case's Finance worker, or the booking's Sales Consultant
-- (document.upload + the booking in their record scope). Everything else is Finance only.
create or replace function app_private.can_attach_finance_document(case_row public.finance_cases)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.has_permission(case_row.organization_id, 'document.upload') and (
    (app_private.has_permission(case_row.organization_id, 'finance.manage')
     and app_private.can_access_branch(case_row.organization_id, case_row.branch_id)
     and (app_private.is_finance_lead(case_row.organization_id) or case_row.assigned_user_id = auth.uid()))
    or exists (
      select 1 from public.bookings booking_row
      where booking_row.id = case_row.booking_id and booking_row.deleted_at is null
        and app_private.has_permission(case_row.organization_id, 'booking.view')
        and app_private.can_access_record(case_row.organization_id, booking_row.branch_id, booking_row.team_id,
                                          booking_row.assigned_user_id)));
$$;
revoke all on function app_private.can_attach_finance_document(public.finance_cases) from public, anon, authenticated;

create or replace function public.set_finance_document(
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
  document_row public.finance_case_documents%rowtype;
  case_row public.finance_cases%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
  next_status text;
  finance_worker boolean;
begin
  if auth.uid() is null or organization is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if target_action not in ('ATTACH', 'SEEN_OFFLINE', 'VERIFY', 'REJECT', 'RESET', 'WAIVE', 'REQUIRE')
     or char_length(coalesce(reason, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_DOCUMENT_ACTION';
  end if;
  select * into document_row from public.finance_case_documents
  where id = target_document_id and organization_id = organization and superseded_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'FINANCE_DOCUMENT_NOT_FOUND';
  end if;
  select * into case_row from public.finance_cases where id = document_row.finance_case_id for update;
  if case_row.deleted_at is not null then
    raise exception using errcode = 'P0002', message = 'FINANCE_DOCUMENT_NOT_FOUND';
  end if;
  if document_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'FINANCE_DOCUMENT_VERSION_CONFLICT';
  end if;
  perform app_private.require_finance_case_open(case_row);
  finance_worker := app_private.has_permission(organization, 'finance.manage')
    and app_private.can_access_branch(organization, case_row.branch_id)
    and (app_private.is_finance_lead(organization) or case_row.assigned_user_id = auth.uid());

  if target_action = 'ATTACH' then
    if not app_private.can_attach_finance_document(case_row) then
      raise exception using errcode = '42501', message = 'FINANCE_DOCUMENT_UPLOAD_DENIED';
    end if;
    if target_object_file_id is null or not exists (
      select 1 from public.object_files file_row
      where file_row.id = target_object_file_id and file_row.organization_id = organization
        and file_row.resource_type = 'finance_case' and file_row.resource_id = case_row.id
        and file_row.deleted_at is null) then
      raise exception using errcode = '22023', message = 'FINANCE_DOCUMENT_FILE_INVALID';
    end if;
    update public.finance_case_documents set status = 'RECEIVED', object_file_id = target_object_file_id,
      seen_offline = false, reject_reason = null, uploaded_by = auth.uid(), uploaded_at = now(),
      verified_by = null, verified_at = null, version = version + 1, updated_at = now()
    where id = document_row.id;
    next_status := 'RECEIVED';
    -- A Sales Consultant's upload tells the case owner it is there to check.
    if not finance_worker then
      perform app_private.notify_finance(case_row,
        array[coalesce(case_row.assigned_user_id, null)]
          || array(select app_private.finance_desk_users(case_row.organization_id, case_row.branch_id, true)),
        'document_uploaded', 'Document uploaded: ' || document_row.document_type,
        'Sales added ' || document_row.document_type || ' to FIN-'
          || (select booking_number from public.bookings where id = case_row.booking_id) || '. Check it.',
        'doc:' || document_row.id || ':' || (document_row.version + 1));
    end if;
  else
    if not finance_worker then
      raise exception using errcode = '42501', message = 'FINANCE_CASE_NOT_YOURS';
    end if;
    if target_action = 'SEEN_OFFLINE' then
      update public.finance_case_documents set status = 'VERIFIED', seen_offline = true, reject_reason = null,
        verified_by = auth.uid(), verified_at = now(), version = version + 1, updated_at = now()
      where id = document_row.id;
      next_status := 'VERIFIED';
    elsif target_action = 'VERIFY' then
      if document_row.status <> 'RECEIVED' then
        raise exception using errcode = '23514', message = 'FINANCE_DOCUMENT_NOT_RECEIVED';
      end if;
      update public.finance_case_documents set status = 'VERIFIED', verified_by = auth.uid(), verified_at = now(),
        version = version + 1, updated_at = now() where id = document_row.id;
      next_status := 'VERIFIED';
    elsif target_action = 'REJECT' then
      if reason is null or char_length(reason) < 3 then
        raise exception using errcode = '22023', message = 'FINANCE_REASON_REQUIRED';
      end if;
      update public.finance_case_documents set status = 'REJECTED', reject_reason = reason,
        verified_by = auth.uid(), verified_at = now(), version = version + 1, updated_at = now()
      where id = document_row.id;
      next_status := 'REJECTED';
      perform app_private.finance_customer_step(case_row, 'DOCUMENT_REJECTED',
        document_row.document_type || ' needs to be given again',
        'Finance could not accept ' || document_row.document_type || ': ' || reason || '. Please ask the customer.', true);
    elsif target_action = 'RESET' then
      update public.finance_case_documents set status = 'MISSING', object_file_id = null, seen_offline = false,
        reject_reason = null, uploaded_by = null, uploaded_at = null, verified_by = null, verified_at = null,
        version = version + 1, updated_at = now() where id = document_row.id;
      next_status := 'MISSING';
    else
      if not app_private.is_finance_lead(organization) then
        raise exception using errcode = '42501', message = 'FINANCE_LEAD_REQUIRED';
      end if;
      if target_action = 'WAIVE' and reason is null then
        raise exception using errcode = '22023', message = 'FINANCE_REASON_REQUIRED';
      end if;
      update public.finance_case_documents set required = (target_action = 'REQUIRE'),
        version = version + 1, updated_at = now() where id = document_row.id;
      next_status := document_row.status;
    end if;
  end if;

  update public.finance_cases set last_activity_at = now(), updated_at = now() where id = case_row.id;
  insert into public.finance_case_events (organization_id, finance_case_id, event, from_status, to_status, actor_id, note, metadata)
  values (organization, case_row.id, 'document_' || lower(target_action), document_row.status, next_status,
    auth.uid(), coalesce(document_row.document_type || coalesce(': ' || reason, ''), reason),
    jsonb_build_object('document_id', document_row.id, 'applicant_role', document_row.applicant_role));
  perform app_private.finance_audit(case_row, 'document_' || lower(target_action),
    jsonb_build_object('document_id', document_row.id, 'document_type', document_row.document_type,
      'object_file_id', target_object_file_id, 'reason', reason));
  return jsonb_build_object('id', document_row.id, 'status', next_status,
    'version', (select version from public.finance_case_documents where id = document_row.id));
end;
$$;
revoke all on function public.set_finance_document(uuid, bigint, text, uuid, text) from public, anon;
grant execute on function public.set_finance_document(uuid, bigint, text, uuid, text) to authenticated;

create or replace function public.add_finance_document(
  target_case_id uuid, target_name text, target_applicant_role text default 'APPLICANT', target_required boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  case_row public.finance_cases%rowtype;
  name text := btrim(coalesce(target_name, ''));
  inserted uuid;
begin
  if char_length(name) not between 2 and 120 or target_applicant_role not in ('APPLICANT', 'CO_APPLICANT') then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_DOCUMENT';
  end if;
  case_row := app_private.lock_finance_case(target_case_id, null, organization);
  perform app_private.require_finance_case_open(case_row);
  if exists (select 1 from public.finance_case_documents where finance_case_id = case_row.id
             and superseded_at is null and applicant_role = target_applicant_role
             and lower(btrim(document_type)) = lower(name)) then
    raise exception using errcode = '23505', message = 'FINANCE_DOCUMENT_EXISTS';
  end if;
  insert into public.finance_case_documents (organization_id, finance_case_id, document_type, applicant_role,
    required, sort_order, status)
  values (organization, case_row.id, name, target_applicant_role, coalesce(target_required, true), 500, 'MISSING')
  returning id into inserted;
  perform app_private.log_finance_event(case_row, 'document_added', case_row.status, case_row.status, name);
  perform app_private.finance_audit(case_row, 'document_added', jsonb_build_object('document_type', name));
  return jsonb_build_object('id', inserted);
end;
$$;
revoke all on function public.add_finance_document(uuid, text, text, boolean) from public, anon;
grant execute on function public.add_finance_document(uuid, text, text, boolean) to authenticated;

-- ------------------------------------------------------------------ applications
create or replace function public.save_finance_application(
  target_case_id uuid,
  target_application_id uuid,
  expected_version bigint,
  target_application jsonb,
  target_override_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  case_row public.finance_cases%rowtype;
  application_row public.finance_applications%rowtype;
  lender_row public.finance_lenders%rowtype;
  own_bank boolean := coalesce((target_application ->> 'customer_own_bank')::boolean, false);
  lender_name text;
  scheme uuid := nullif(target_application ->> 'scheme_id', '')::uuid;
  missing integer;
  override_note text := nullif(btrim(coalesce(target_override_note, '')), '');
  saved uuid;
begin
  if target_application is null or jsonb_typeof(target_application) <> 'object' then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_APPLICATION';
  end if;
  case_row := app_private.lock_finance_case(target_case_id, null, organization);
  perform app_private.require_finance_case_open(case_row);
  if case_row.status in ('APPROVED', 'DO_RECEIVED') and target_application_id is null then
    raise exception using errcode = '23514', message = 'FINANCE_ALREADY_APPROVED';
  end if;

  if own_bank then
    lender_name := btrim(coalesce(target_application ->> 'lender_name', ''));
  else
    select * into lender_row from public.finance_lenders
    where id = nullif(target_application ->> 'lender_id', '')::uuid and organization_id = organization
      and deleted_at is null and active;
    if not found then
      raise exception using errcode = '22023', message = 'FINANCE_LENDER_INVALID';
    end if;
    lender_name := lender_row.name;
    if scheme is not null and not exists (
      select 1 from public.finance_lender_schemes where id = scheme and lender_id = lender_row.id and active
        and (valid_until is null or valid_until >= current_date)) then
      raise exception using errcode = '22023', message = 'FINANCE_SCHEME_INVALID';
    end if;
  end if;
  if char_length(coalesce(lender_name, '')) < 2 then
    raise exception using errcode = '22023', message = 'FINANCE_LENDER_INVALID';
  end if;

  if target_application_id is null then
    -- Required documents first, unless the person says why it can go without them.
    select count(*) into missing from public.finance_case_documents
    where finance_case_id = case_row.id and superseded_at is null and required and status in ('MISSING', 'REJECTED');
    if missing > 0 and override_note is null then
      raise exception using errcode = '23514', message = 'FINANCE_DOCUMENTS_INCOMPLETE';
    end if;
    if not own_bank and exists (select 1 from public.finance_applications where finance_case_id = case_row.id
               and lender_id = lender_row.id and status not in ('REJECTED', 'WITHDRAWN')) then
      raise exception using errcode = '23505', message = 'FINANCE_APPLICATION_EXISTS';
    end if;
    begin
      insert into public.finance_applications (organization_id, finance_case_id, lender_id, lender_name,
        customer_own_bank, scheme_id, application_number, requested_amount, interest_rate, tenure_months,
        submitted_at, created_by)
      values (organization, case_row.id, case when own_bank then null else lender_row.id end, lender_name, own_bank,
        case when own_bank then null else scheme end,
        nullif(btrim(target_application ->> 'application_number'), ''),
        coalesce((nullif(target_application ->> 'requested_amount', ''))::numeric, case_row.loan_amount),
        (nullif(target_application ->> 'interest_rate', ''))::numeric,
        (nullif(target_application ->> 'tenure_months', ''))::integer,
        coalesce((nullif(target_application ->> 'submitted_at', ''))::timestamptz, now()), auth.uid())
      returning id into saved;
    exception
      when invalid_text_representation or check_violation or numeric_value_out_of_range or datetime_field_overflow then
        raise exception using errcode = '22023', message = 'INVALID_FINANCE_APPLICATION';
    end;
    perform app_private.log_finance_event(case_row, 'application_submitted', case_row.status, case_row.status,
      lender_name || coalesce(' · ' || nullif(btrim(target_application ->> 'application_number'), ''), '')
        || coalesce(' · sent without all documents: ' || override_note, ''),
      jsonb_build_object('application_id', saved));
    perform app_private.finance_audit(case_row, 'application_submitted',
      jsonb_build_object('application_id', saved, 'lender', lender_name, 'override_note', override_note));
    if not exists (select 1 from public.finance_applications where finance_case_id = case_row.id and id <> saved) then
      perform app_private.finance_customer_step(case_row, 'APPLIED', 'Loan application sent',
        'The loan application went to ' || lender_name || '.', true);
    end if;
  else
    select * into application_row from public.finance_applications
    where id = target_application_id and finance_case_id = case_row.id for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'FINANCE_APPLICATION_NOT_FOUND';
    end if;
    if application_row.version <> expected_version then
      raise exception using errcode = 'PT409', message = 'FINANCE_APPLICATION_VERSION_CONFLICT';
    end if;
    begin
      update public.finance_applications set
        lender_id = case when own_bank then null else lender_row.id end, lender_name = lender_name,
        customer_own_bank = own_bank, scheme_id = case when own_bank then null else scheme end,
        application_number = nullif(btrim(target_application ->> 'application_number'), ''),
        requested_amount = coalesce((nullif(target_application ->> 'requested_amount', ''))::numeric, requested_amount),
        interest_rate = coalesce((nullif(target_application ->> 'interest_rate', ''))::numeric, interest_rate),
        tenure_months = coalesce((nullif(target_application ->> 'tenure_months', ''))::integer, tenure_months),
        version = version + 1, updated_at = now()
      where id = application_row.id;
    exception
      when invalid_text_representation or check_violation or numeric_value_out_of_range then
        raise exception using errcode = '22023', message = 'INVALID_FINANCE_APPLICATION';
    end;
    saved := application_row.id;
    perform app_private.log_finance_event(case_row, 'application_edited', case_row.status, case_row.status, lender_name,
      jsonb_build_object('application_id', saved));
    perform app_private.finance_audit(case_row, 'application_edited', jsonb_build_object('application_id', saved,
      'changes', target_application));
  end if;
  perform app_private.refresh_finance_case_status(case_row.id);
  return app_private.finance_case_result(case_row.id) || jsonb_build_object('application_id', saved);
end;
$$;
revoke all on function public.save_finance_application(uuid, uuid, bigint, jsonb, text) from public, anon;
grant execute on function public.save_finance_application(uuid, uuid, bigint, jsonb, text) to authenticated;

create or replace function public.update_finance_application(
  target_application_id uuid,
  expected_version bigint,
  target_action text,
  target_details jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  application_row public.finance_applications%rowtype;
  case_row public.finance_cases%rowtype;
  details jsonb := coalesce(target_details, '{}'::jsonb);
  text_value text := nullif(btrim(coalesce(details ->> 'text', '')), '');
  next_status text;
  sanctioned numeric;
  rate numeric;
  tenure integer;
  emi_value numeric;
  booking_number text;
begin
  if target_action not in ('UNDER_REVIEW', 'QUERY', 'QUERY_ANSWERED', 'APPROVE', 'REJECT', 'WITHDRAW')
     or char_length(coalesce(text_value, '')) > 1000 then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_ACTION';
  end if;
  select * into application_row from public.finance_applications
  where id = target_application_id and organization_id = organization for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'FINANCE_APPLICATION_NOT_FOUND';
  end if;
  case_row := app_private.lock_finance_case(application_row.finance_case_id, null, organization);
  perform app_private.require_finance_case_open(case_row);
  if application_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'FINANCE_APPLICATION_VERSION_CONFLICT';
  end if;
  if application_row.status in ('REJECTED', 'WITHDRAWN')
     or (application_row.status = 'APPROVED' and target_action not in ('WITHDRAW', 'APPROVE')) then
    raise exception using errcode = '23514', message = 'FINANCE_APPLICATION_CLOSED';
  end if;
  if application_row.id = case_row.chosen_application_id and target_action = 'WITHDRAW' then
    raise exception using errcode = '23514', message = 'FINANCE_APPLICATION_CHOSEN';
  end if;
  select b.booking_number into booking_number from public.bookings b where b.id = case_row.booking_id;

  begin
    if target_action = 'UNDER_REVIEW' then
      update public.finance_applications set status = 'UNDER_REVIEW', version = version + 1, updated_at = now()
      where id = application_row.id;
      next_status := 'UNDER_REVIEW';
    elsif target_action = 'QUERY' then
      if text_value is null then
        raise exception using errcode = '22023', message = 'FINANCE_QUERY_TEXT_REQUIRED';
      end if;
      update public.finance_applications set status = 'QUERY_RAISED', query_text = text_value,
        query_raised_at = now(), query_resolved_at = null, version = version + 1, updated_at = now()
      where id = application_row.id;
      next_status := 'QUERY_RAISED';
      perform app_private.finance_customer_step(case_row, 'QUERY', application_row.lender_name || ' asked for more',
        application_row.lender_name || ' needs: ' || text_value || ' (' || booking_number || ').', true);
    elsif target_action = 'QUERY_ANSWERED' then
      if application_row.status <> 'QUERY_RAISED' then
        raise exception using errcode = '23514', message = 'FINANCE_NO_OPEN_QUERY';
      end if;
      update public.finance_applications set status = 'UNDER_REVIEW', query_resolved_at = now(),
        version = version + 1, updated_at = now() where id = application_row.id;
      next_status := 'UNDER_REVIEW';
    elsif target_action = 'APPROVE' then
      sanctioned := (nullif(details ->> 'sanctioned_amount', ''))::numeric;
      rate := (nullif(details ->> 'interest_rate', ''))::numeric;
      tenure := (nullif(details ->> 'tenure_months', ''))::integer;
      if sanctioned is null or sanctioned <= 0 or rate is null or tenure is null then
        raise exception using errcode = '22023', message = 'FINANCE_APPROVAL_DETAILS_REQUIRED';
      end if;
      emi_value := coalesce((nullif(details ->> 'emi', ''))::numeric, app_private.finance_emi(sanctioned, rate, tenure));
      update public.finance_applications set status = 'APPROVED', sanctioned_amount = sanctioned,
        interest_rate = rate, tenure_months = tenure, emi = emi_value,
        processing_fee = (nullif(details ->> 'processing_fee', ''))::numeric,
        query_resolved_at = coalesce(query_resolved_at, case when query_raised_at is not null then now() end),
        decided_at = now(), version = version + 1, updated_at = now()
      where id = application_row.id;
      next_status := 'APPROVED';
    elsif target_action = 'REJECT' then
      if text_value is null then
        raise exception using errcode = '22023', message = 'FINANCE_REASON_REQUIRED';
      end if;
      update public.finance_applications set status = 'REJECTED', rejection_reason = text_value,
        decided_at = now(), version = version + 1, updated_at = now() where id = application_row.id;
      next_status := 'REJECTED';
    else
      update public.finance_applications set status = 'WITHDRAWN', rejection_reason = text_value,
        decided_at = now(), version = version + 1, updated_at = now() where id = application_row.id;
      next_status := 'WITHDRAWN';
    end if;
  exception
    when invalid_text_representation or check_violation or numeric_value_out_of_range then
      raise exception using errcode = '22023', message = 'INVALID_FINANCE_APPLICATION';
  end;

  perform app_private.log_finance_event(case_row, 'application_' || lower(next_status), application_row.status,
    next_status, application_row.lender_name || coalesce(': ' || text_value, ''),
    jsonb_build_object('application_id', application_row.id, 'sanctioned_amount', sanctioned,
      'interest_rate', rate, 'tenure_months', tenure, 'emi', emi_value));
  perform app_private.finance_audit(case_row, 'application_' || lower(next_status),
    jsonb_build_object('application_id', application_row.id, 'lender', application_row.lender_name,
      'details', details));
  perform app_private.refresh_finance_case_status(case_row.id);
  return app_private.finance_case_result(case_row.id) || jsonb_build_object('application_id', application_row.id,
    'application_status', next_status,
    'application_version', (select version from public.finance_applications where id = application_row.id));
end;
$$;
revoke all on function public.update_finance_application(uuid, bigint, text, jsonb) from public, anon;
grant execute on function public.update_finance_application(uuid, bigint, text, jsonb) to authenticated;

create or replace function public.choose_finance_application(target_case_id uuid, expected_version bigint, target_application_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  case_row public.finance_cases%rowtype;
  application_row public.finance_applications%rowtype;
  percent numeric;
begin
  case_row := app_private.lock_finance_case(target_case_id, expected_version, organization);
  perform app_private.require_finance_case_open(case_row);
  if case_row.status = 'DO_RECEIVED' then
    raise exception using errcode = '23514', message = 'FINANCE_DO_ALREADY_RECEIVED';
  end if;
  select * into application_row from public.finance_applications
  where id = target_application_id and finance_case_id = case_row.id;
  if not found or application_row.status <> 'APPROVED' then
    raise exception using errcode = '23514', message = 'FINANCE_APPLICATION_NOT_APPROVED';
  end if;
  update public.finance_cases set status = 'APPROVED', chosen_application_id = application_row.id,
    lender = left(application_row.lender_name, 160),
    application_reference = case when char_length(coalesce(application_row.application_number, '')) >= 2
                                 then application_row.application_number end,
    approved_amount = application_row.sanctioned_amount, loan_amount = application_row.sanctioned_amount,
    interest_rate = application_row.interest_rate, tenure_months = application_row.tenure_months,
    emi = application_row.emi, processing_fee = application_row.processing_fee,
    hypothecation_bank = coalesce(hypothecation_bank, left(application_row.lender_name, 160)),
    due_at = now() + interval '3 days', version = version + 1, updated_at = now()
  where id = case_row.id;
  -- Payout the dealer can expect from this lender (Finance Manager only reads it).
  if not application_row.customer_own_bank then
    select payout_percent into percent from public.finance_lender_payouts where lender_id = application_row.lender_id;
  end if;
  insert into public.finance_case_payouts (finance_case_id, organization_id, payout_percent, payout_expected, updated_by)
  values (case_row.id, organization, coalesce(percent, 0),
    round(application_row.sanctioned_amount * coalesce(percent, 0) / 100, 2), auth.uid())
  on conflict (finance_case_id) do update set payout_percent = excluded.payout_percent,
    payout_expected = excluded.payout_expected, updated_by = excluded.updated_by, updated_at = now();
  perform app_private.log_finance_event(case_row, 'offer_chosen', case_row.status, 'APPROVED',
    application_row.lender_name, jsonb_build_object('application_id', application_row.id,
      'sanctioned_amount', application_row.sanctioned_amount));
  perform app_private.finance_audit(case_row, 'offer_chosen', jsonb_build_object('application_id', application_row.id,
    'lender', application_row.lender_name, 'sanctioned_amount', application_row.sanctioned_amount));
  perform app_private.finance_customer_step(case_row, 'APPROVED', 'Loan approved',
    application_row.lender_name || ' approved ' || to_char(application_row.sanctioned_amount, 'FM99,99,99,999')
      || ' for ' || application_row.tenure_months || ' months at ' || application_row.interest_rate || '%.', true);
  return app_private.finance_case_result(case_row.id);
end;
$$;
revoke all on function public.choose_finance_application(uuid, bigint, uuid) from public, anon;
grant execute on function public.choose_finance_application(uuid, bigint, uuid) to authenticated;

-- ------------------------------------------------------------------ DO and disbursement
create or replace function public.record_finance_do(
  target_case_id uuid, expected_version bigint, target_do_number text, target_do_amount numeric,
  target_do_date date, target_file_id uuid default null, target_hypothecation_bank text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  case_row public.finance_cases%rowtype;
  number_value text := nullif(btrim(coalesce(target_do_number, '')), '');
  bank text := nullif(btrim(coalesce(target_hypothecation_bank, '')), '');
begin
  case_row := app_private.lock_finance_case(target_case_id, expected_version, organization);
  if case_row.status not in ('APPROVED', 'DO_RECEIVED') then
    raise exception using errcode = '23514', message = 'FINANCE_NOT_APPROVED';
  end if;
  if number_value is null or char_length(number_value) > 80 or target_do_amount is null or target_do_amount <= 0
     or target_do_amount > 1000000000 or target_do_date is null or target_do_date > current_date + 1
     or target_do_date < current_date - 365 or char_length(coalesce(bank, '')) > 160 then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_DO';
  end if;
  if target_file_id is not null and not exists (
    select 1 from public.object_files where id = target_file_id and organization_id = organization
      and resource_type = 'finance_case' and resource_id = case_row.id and deleted_at is null) then
    raise exception using errcode = '22023', message = 'FINANCE_DOCUMENT_FILE_INVALID';
  end if;
  update public.finance_cases set status = 'DO_RECEIVED', do_number = number_value, do_amount = target_do_amount,
    do_date = target_do_date, do_file_id = coalesce(target_file_id, do_file_id),
    hypothecation_bank = coalesce(bank, hypothecation_bank), due_at = now() + interval '5 days',
    version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_finance_event(case_row, 'do_received', case_row.status, 'DO_RECEIVED',
    'DO ' || number_value || ' for ' || to_char(target_do_amount, 'FM99,99,99,999'),
    jsonb_build_object('do_number', number_value, 'do_amount', target_do_amount, 'do_date', target_do_date));
  perform app_private.finance_audit(case_row, 'do_received', jsonb_build_object('do_number', number_value,
    'do_amount', target_do_amount, 'do_date', target_do_date, 'file_id', target_file_id));
  if case_row.status = 'APPROVED' then
    perform app_private.finance_customer_step(case_row, 'DO_RECEIVED', 'Finance cleared for delivery',
      'The bank''s Delivery Order (' || number_value || ') is in. Finance is cleared for delivery.', true);
  end if;
  return app_private.finance_case_result(case_row.id);
end;
$$;
revoke all on function public.record_finance_do(uuid, bigint, text, numeric, date, uuid, text) from public, anon;
grant execute on function public.record_finance_do(uuid, bigint, text, numeric, date, uuid, text) to authenticated;

create or replace function public.record_finance_disbursement(
  target_case_id uuid, expected_version bigint, target_amount numeric, target_disbursed_at timestamptz,
  target_utr text, target_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  case_row public.finance_cases%rowtype;
  booking_row public.bookings%rowtype;
  utr text := nullif(btrim(coalesce(target_utr, '')), '');
  summary jsonb;
  posted numeric := 0;
  payment uuid;
  lender_name text;
begin
  if target_request_id is null then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_DISBURSEMENT';
  end if;
  -- Replay of the same request: answer with what was recorded.
  select * into case_row from public.finance_cases where id = target_case_id and organization_id = organization;
  if found and case_row.status = 'DISBURSED' and exists (
    select 1 from public.audit_logs where organization_id = organization and request_id = target_request_id
      and action = 'finance_case.disbursed' and resource_id = target_case_id::text) then
    return app_private.finance_case_result(case_row.id) || jsonb_build_object('replayed', true);
  end if;
  case_row := app_private.lock_finance_case(target_case_id, expected_version, organization);
  if case_row.status not in ('APPROVED', 'DO_RECEIVED') then
    raise exception using errcode = '23514', message = 'FINANCE_NOT_APPROVED';
  end if;
  if target_amount is null or target_amount <= 0 or target_amount > 1000000000
     or target_disbursed_at is null or target_disbursed_at > now() + interval '5 minutes'
     or target_disbursed_at < now() - interval '1 year' or char_length(coalesce(utr, '')) > 80 then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_DISBURSEMENT';
  end if;
  select * into booking_row from public.bookings where id = case_row.booking_id for update;
  lender_name := coalesce(case_row.lender, 'Lender');

  -- The money reaches the booking's payment ledger (up to what is still due).
  summary := app_private.booking_payment_summary(booking_row);
  posted := least(round(target_amount, 2), coalesce((summary ->> 'balance')::numeric, 0));
  if posted > 0 and booking_row.status <> 'CANCELLED' then
    insert into public.booking_payments (organization_id, branch_id, booking_id, amount, payment_mode, reference,
      notes, received_at, received_by, request_id)
    values (organization, booking_row.branch_id, booking_row.id, posted, 'FINANCE_DISBURSEMENT',
      left(coalesce(utr, case_row.do_number), 120), left('Loan disbursed by ' || lender_name, 500),
      target_disbursed_at, auth.uid(), target_request_id)
    returning id into payment;
    insert into public.activities (organization_id, customer_id, lead_id, activity_type, actor_id, metadata)
    values (organization, booking_row.customer_id, booking_row.lead_id, 'BOOKING_PAYMENT_RECORDED', auth.uid(),
      jsonb_build_object('booking_id', booking_row.id, 'payment_id', payment, 'amount', posted,
        'payment_mode', 'FINANCE_DISBURSEMENT',
        'payment_status', app_private.booking_payment_summary(booking_row) ->> 'status'));
  end if;

  update public.finance_cases set status = 'DISBURSED', disbursed_amount = round(target_amount, 2),
    disbursed_at = target_disbursed_at, disbursement_utr = utr, disbursement_payment_id = payment,
    next_followup_at = null, due_at = null, closed_at = now(), closed_by = auth.uid(),
    version = version + 1, updated_at = now()
  where id = case_row.id;
  perform app_private.log_finance_event(case_row, 'disbursed', case_row.status, 'DISBURSED',
    to_char(target_amount, 'FM99,99,99,999') || coalesce(' · UTR ' || utr, '')
      || case when posted < round(target_amount, 2)
              then ' · ' || to_char(posted, 'FM99,99,99,999') || ' posted to the booking (rest was already paid)' else '' end,
    jsonb_build_object('amount', target_amount, 'posted', posted, 'payment_id', payment));
  perform app_private.finance_audit(case_row, 'disbursed', jsonb_build_object('amount', target_amount,
    'posted', posted, 'utr', utr, 'payment_id', payment), target_request_id);
  perform app_private.finance_customer_step(case_row, 'DISBURSED', 'Loan disbursed',
    lender_name || ' paid ' || to_char(target_amount, 'FM99,99,99,999') || ' for ' || booking_row.booking_number || '.', true);
  return app_private.finance_case_result(case_row.id) || jsonb_build_object('posted', posted, 'payment_id', payment,
    'replayed', false);
end;
$$;
revoke all on function public.record_finance_disbursement(uuid, bigint, numeric, timestamptz, text, uuid) from public, anon;
grant execute on function public.record_finance_disbursement(uuid, bigint, numeric, timestamptz, text, uuid) to authenticated;

create or replace function public.record_finance_payout(
  target_case_id uuid, target_percent numeric, target_expected numeric, target_received numeric,
  target_received_at date, target_reference text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  case_row public.finance_cases%rowtype;
begin
  if not app_private.is_finance_lead(organization) then
    raise exception using errcode = '42501', message = 'FINANCE_LEAD_REQUIRED';
  end if;
  case_row := app_private.lock_finance_case(target_case_id, null, organization, false);
  if case_row.status not in ('APPROVED', 'DO_RECEIVED', 'DISBURSED') then
    raise exception using errcode = '23514', message = 'FINANCE_NOT_APPROVED';
  end if;
  if (target_percent is not null and (target_percent < 0 or target_percent > 20))
     or (target_expected is not null and target_expected < 0) or (target_received is not null and target_received < 0)
     or (target_received is not null and target_received_at is null)
     or char_length(coalesce(target_reference, '')) > 120 then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_PAYOUT';
  end if;
  insert into public.finance_case_payouts (finance_case_id, organization_id, payout_percent, payout_expected,
    payout_received, payout_received_at, payout_reference, updated_by)
  values (case_row.id, organization, target_percent, target_expected, target_received, target_received_at,
    nullif(btrim(coalesce(target_reference, '')), ''), auth.uid())
  on conflict (finance_case_id) do update set payout_percent = excluded.payout_percent,
    payout_expected = excluded.payout_expected, payout_received = excluded.payout_received,
    payout_received_at = excluded.payout_received_at, payout_reference = excluded.payout_reference,
    updated_by = excluded.updated_by, updated_at = now();
  insert into public.finance_case_events (organization_id, finance_case_id, event, actor_id, note, metadata)
  values (organization, case_row.id, 'payout_recorded', auth.uid(), null,
    jsonb_build_object('payout', jsonb_build_object('percent', target_percent, 'expected', target_expected,
      'received', target_received)));
  perform app_private.finance_audit(case_row, 'payout_recorded', jsonb_build_object('percent', target_percent,
    'expected', target_expected, 'received', target_received, 'received_at', target_received_at));
  return jsonb_build_object('id', case_row.id);
end;
$$;
revoke all on function public.record_finance_payout(uuid, numeric, numeric, numeric, date, text) from public, anon;
grant execute on function public.record_finance_payout(uuid, numeric, numeric, numeric, date, text) to authenticated;

create or replace function public.close_finance_case(
  target_case_id uuid, expected_version bigint, target_outcome text, target_reason text,
  target_finance_not_needed boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  case_row public.finance_cases%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
begin
  if target_outcome not in ('REJECTED', 'CANCELLED') or reason is null or char_length(reason) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'FINANCE_REASON_REQUIRED';
  end if;
  case_row := app_private.lock_finance_case(target_case_id, expected_version, organization);
  perform app_private.require_finance_case_open(case_row);
  update public.finance_cases set status = target_outcome, close_reason = reason, closed_at = now(),
    closed_by = auth.uid(), next_followup_at = null, version = version + 1, updated_at = now()
  where id = case_row.id;
  update public.finance_applications set status = 'WITHDRAWN', rejection_reason = 'Case closed: ' || reason,
    decided_at = now(), version = version + 1, updated_at = now()
  where finance_case_id = case_row.id and status in ('SUBMITTED', 'UNDER_REVIEW', 'QUERY_RAISED');
  perform app_private.log_finance_event(case_row, lower(target_outcome), case_row.status, target_outcome, reason);
  perform app_private.finance_audit(case_row, lower(target_outcome), jsonb_build_object('reason', reason,
    'finance_not_needed', target_finance_not_needed));
  perform app_private.finance_customer_step(case_row, target_outcome,
    case when target_outcome = 'REJECTED' then 'Loan not approved' else 'Finance case closed' end, reason, true);
  -- The customer pays without a loan: the booking stops asking for finance.
  if target_finance_not_needed then
    update public.bookings set finance_required = false, version = version + 1, updated_at = now()
    where id = case_row.booking_id and finance_required;
  end if;
  return app_private.finance_case_result(case_row.id);
end;
$$;
revoke all on function public.close_finance_case(uuid, bigint, text, text, boolean) from public, anon;
grant execute on function public.close_finance_case(uuid, bigint, text, text, boolean) to authenticated;

-- What the customer was sent (by the CRM's own channel or by hand). The message text is built
-- here so the desk sends the same wording every time.
create or replace function public.log_finance_customer_message(
  target_case_id uuid, target_kind text, target_channel text, target_mode text, target_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  case_row public.finance_cases%rowtype;
  booking_row public.bookings%rowtype;
  message text;
begin
  if target_kind not in ('DOCUMENTS', 'OFFERS') or target_channel not in ('WHATSAPP', 'SMS', 'EMAIL', 'CALL', 'OTHER')
     or target_mode not in ('MANUAL', 'PREVIEW') or char_length(coalesce(target_note, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_MESSAGE';
  end if;
  case_row := app_private.lock_finance_case(target_case_id, null, organization);
  select * into booking_row from public.bookings where id = case_row.booking_id;
  if target_kind = 'DOCUMENTS' then
    message := 'Hello ' || (select full_name from public.customers where id = case_row.customer_id)
      || ', for your car loan (booking ' || booking_row.booking_number || ') please share: '
      || coalesce((select string_agg(document_type
                     || case when applicant_role = 'CO_APPLICANT' then ' (co-applicant)' else '' end
                     || case when status = 'REJECTED' then ' — again, ' || coalesce(reject_reason, 'not clear') else '' end,
                     '; ' order by applicant_role, sort_order)
                   from public.finance_case_documents
                   where finance_case_id = case_row.id and superseded_at is null and required
                     and status in ('MISSING', 'REJECTED')), 'nothing more — all documents are in')
      || '. Thank you.';
  else
    message := 'Hello ' || (select full_name from public.customers where id = case_row.customer_id)
      || ', loan offers for booking ' || booking_row.booking_number || ': '
      || coalesce((select string_agg(lender_name || ' — ' || to_char(sanctioned_amount, 'FM99,99,99,999')
                     || ' at ' || interest_rate || '% for ' || tenure_months || ' months, EMI '
                     || to_char(emi, 'FM99,99,999') || coalesce(', fee ' || to_char(processing_fee, 'FM99,99,999'), ''),
                     '; ' order by emi)
                   from public.finance_applications
                   where finance_case_id = case_row.id and status = 'APPROVED'), 'none approved yet')
      || '. Tell us which one you prefer.';
  end if;
  if target_mode = 'PREVIEW' then
    return jsonb_build_object('message', message);
  end if;
  if target_kind = 'DOCUMENTS' then
    update public.finance_cases set documents_requested_at = now(), last_activity_at = now() where id = case_row.id;
  end if;
  insert into public.finance_case_events (organization_id, finance_case_id, event, actor_id, note, metadata)
  values (organization, case_row.id, 'customer_' || lower(target_kind) || '_sent', auth.uid(),
    initcap(lower(target_channel)) || ' (sent by hand)' || coalesce(' · ' || nullif(btrim(target_note), ''), ''),
    jsonb_build_object('channel', target_channel, 'mode', 'MANUAL', 'message', message));
  insert into public.activities (organization_id, customer_id, lead_id, activity_type, actor_id, metadata)
  values (organization, case_row.customer_id, booking_row.lead_id, 'COMMUNICATION_MARKED', auth.uid(),
    jsonb_build_object('channel', target_channel, 'mode', 'MANUAL', 'finance_case_id', case_row.id,
      'title', case when target_kind = 'DOCUMENTS' then 'Loan documents requested' else 'Loan offers shared' end,
      'detail', message));
  perform app_private.finance_audit(case_row, 'customer_' || lower(target_kind) || '_sent',
    jsonb_build_object('channel', target_channel, 'mode', 'MANUAL'));
  return jsonb_build_object('message', message, 'logged', true);
end;
$$;
revoke all on function public.log_finance_customer_message(uuid, text, text, text, text) from public, anon;
grant execute on function public.log_finance_customer_message(uuid, text, text, text, text) to authenticated;

-- ------------------------------------------------------------------ lenders and checklist settings
create or replace function public.save_finance_lender(target_lender_id uuid, expected_version bigint, target_lender jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  lender_row public.finance_lenders%rowtype;
  branches uuid[];
  saved uuid;
  percent numeric := (nullif(target_lender ->> 'payout_percent', ''))::numeric;
begin
  if not app_private.is_finance_lead(organization) then
    raise exception using errcode = '42501', message = 'FINANCE_LEAD_REQUIRED';
  end if;
  if target_lender is null or char_length(btrim(coalesce(target_lender ->> 'name', ''))) not between 2 and 120
     or coalesce(target_lender ->> 'lender_type', 'BANK') not in ('BANK', 'NBFC', 'CAPTIVE', 'OTHER')
     or (percent is not null and (percent < 0 or percent > 20)) then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_LENDER';
  end if;
  if jsonb_typeof(target_lender -> 'branch_ids') = 'array' and jsonb_array_length(target_lender -> 'branch_ids') > 0 then
    branches := array(select value::uuid from jsonb_array_elements_text(target_lender -> 'branch_ids'));
    if exists (select 1 from unnest(branches) b where not app_private.can_access_branch(organization, b)) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
  end if;
  begin
    if target_lender_id is null then
      insert into public.finance_lenders (organization_id, name, lender_type, branch_ids, contact_name, contact_phone,
        contact_email, notes, created_by)
      values (organization, btrim(target_lender ->> 'name'), coalesce(target_lender ->> 'lender_type', 'BANK'), branches,
        nullif(btrim(target_lender ->> 'contact_name'), ''), nullif(btrim(target_lender ->> 'contact_phone'), ''),
        nullif(btrim(target_lender ->> 'contact_email'), ''), nullif(btrim(target_lender ->> 'notes'), ''), auth.uid())
      returning id into saved;
    else
      select * into lender_row from public.finance_lenders
      where id = target_lender_id and organization_id = organization and deleted_at is null for update;
      if not found then
        raise exception using errcode = 'P0002', message = 'FINANCE_LENDER_NOT_FOUND';
      end if;
      if lender_row.version <> expected_version then
        raise exception using errcode = 'PT409', message = 'FINANCE_LENDER_VERSION_CONFLICT';
      end if;
      update public.finance_lenders set name = btrim(target_lender ->> 'name'),
        lender_type = coalesce(target_lender ->> 'lender_type', lender_type), branch_ids = branches,
        contact_name = nullif(btrim(target_lender ->> 'contact_name'), ''),
        contact_phone = nullif(btrim(target_lender ->> 'contact_phone'), ''),
        contact_email = nullif(btrim(target_lender ->> 'contact_email'), ''),
        notes = nullif(btrim(target_lender ->> 'notes'), ''),
        active = coalesce((target_lender ->> 'active')::boolean, active),
        version = version + 1, updated_at = now()
      where id = lender_row.id;
      saved := lender_row.id;
    end if;
  exception
    when unique_violation then
      raise exception using errcode = '23505', message = 'FINANCE_LENDER_EXISTS';
    when check_violation or invalid_text_representation then
      raise exception using errcode = '22023', message = 'INVALID_FINANCE_LENDER';
  end;
  insert into public.finance_lender_payouts (lender_id, organization_id, payout_percent, updated_by)
  values (saved, organization, coalesce(percent, 0), auth.uid())
  on conflict (lender_id) do update set payout_percent = coalesce(percent, public.finance_lender_payouts.payout_percent),
    updated_by = auth.uid(), updated_at = now();
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), case when target_lender_id is null then 'finance_lender.created' else 'finance_lender.updated' end,
    'finance_lender', saved::text, target_lender);
  return jsonb_build_object('id', saved, 'version', (select version from public.finance_lenders where id = saved));
end;
$$;
revoke all on function public.save_finance_lender(uuid, bigint, jsonb) from public, anon;
grant execute on function public.save_finance_lender(uuid, bigint, jsonb) to authenticated;

create or replace function public.save_finance_lender_scheme(
  target_scheme_id uuid, expected_version bigint, target_lender_id uuid, target_scheme jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  scheme_row public.finance_lender_schemes%rowtype;
  models uuid[];
  saved uuid;
begin
  if not app_private.is_finance_lead(organization) then
    raise exception using errcode = '42501', message = 'FINANCE_LEAD_REQUIRED';
  end if;
  if not exists (select 1 from public.finance_lenders where id = target_lender_id and organization_id = organization
                 and deleted_at is null) then
    raise exception using errcode = 'P0002', message = 'FINANCE_LENDER_NOT_FOUND';
  end if;
  if jsonb_typeof(target_scheme -> 'model_ids') = 'array' and jsonb_array_length(target_scheme -> 'model_ids') > 0 then
    models := array(select value::uuid from jsonb_array_elements_text(target_scheme -> 'model_ids'));
  end if;
  begin
    if target_scheme_id is null then
      insert into public.finance_lender_schemes (organization_id, lender_id, name, interest_rate, max_tenure_months,
        valid_until, model_ids, notes, created_by)
      values (organization, target_lender_id, btrim(target_scheme ->> 'name'),
        (nullif(target_scheme ->> 'interest_rate', ''))::numeric, (nullif(target_scheme ->> 'max_tenure_months', ''))::integer,
        (nullif(target_scheme ->> 'valid_until', ''))::date, models, nullif(btrim(target_scheme ->> 'notes'), ''), auth.uid())
      returning id into saved;
    else
      select * into scheme_row from public.finance_lender_schemes
      where id = target_scheme_id and organization_id = organization for update;
      if not found then
        raise exception using errcode = 'P0002', message = 'FINANCE_SCHEME_NOT_FOUND';
      end if;
      if scheme_row.version <> expected_version then
        raise exception using errcode = 'PT409', message = 'FINANCE_SCHEME_VERSION_CONFLICT';
      end if;
      update public.finance_lender_schemes set name = btrim(target_scheme ->> 'name'),
        interest_rate = (nullif(target_scheme ->> 'interest_rate', ''))::numeric,
        max_tenure_months = (nullif(target_scheme ->> 'max_tenure_months', ''))::integer,
        valid_until = (nullif(target_scheme ->> 'valid_until', ''))::date, model_ids = models,
        notes = nullif(btrim(target_scheme ->> 'notes'), ''),
        active = coalesce((target_scheme ->> 'active')::boolean, active),
        version = version + 1, updated_at = now()
      where id = scheme_row.id;
      saved := scheme_row.id;
    end if;
  exception
    when check_violation or invalid_text_representation or not_null_violation or datetime_field_overflow then
      raise exception using errcode = '22023', message = 'INVALID_FINANCE_SCHEME';
  end;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'finance_lender.scheme_saved', 'finance_lender', target_lender_id::text,
    target_scheme || jsonb_build_object('scheme_id', saved));
  return jsonb_build_object('id', saved);
end;
$$;
revoke all on function public.save_finance_lender_scheme(uuid, bigint, uuid, jsonb) from public, anon;
grant execute on function public.save_finance_lender_scheme(uuid, bigint, uuid, jsonb) to authenticated;

create or replace function public.save_finance_document_type(
  target_type_id uuid, expected_version bigint, target_applicant_type text, target_name text,
  target_required boolean, target_sort_order integer, target_active boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.manage');
  type_row public.finance_document_types%rowtype;
  saved uuid;
begin
  if not app_private.is_finance_lead(organization) then
    raise exception using errcode = '42501', message = 'FINANCE_LEAD_REQUIRED';
  end if;
  if target_applicant_type not in ('SALARIED', 'SELF_EMPLOYED', 'COMPANY', 'CO_APPLICANT')
     or char_length(btrim(coalesce(target_name, ''))) not between 2 and 120
     or coalesce(target_sort_order, 100) not between 0 and 10000 then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_DOCUMENT';
  end if;
  begin
    if target_type_id is null then
      insert into public.finance_document_types (organization_id, applicant_type, name, required, sort_order, active)
      values (organization, target_applicant_type, btrim(target_name), coalesce(target_required, true),
        coalesce(target_sort_order, 100), coalesce(target_active, true))
      returning id into saved;
    else
      select * into type_row from public.finance_document_types
      where id = target_type_id and organization_id = organization for update;
      if not found then
        raise exception using errcode = 'P0002', message = 'FINANCE_DOCUMENT_TYPE_NOT_FOUND';
      end if;
      if type_row.version <> expected_version then
        raise exception using errcode = 'PT409', message = 'FINANCE_DOCUMENT_TYPE_VERSION_CONFLICT';
      end if;
      update public.finance_document_types set applicant_type = target_applicant_type, name = btrim(target_name),
        required = coalesce(target_required, required), sort_order = coalesce(target_sort_order, sort_order),
        active = coalesce(target_active, active), version = version + 1, updated_at = now()
      where id = type_row.id;
      saved := type_row.id;
    end if;
  exception
    when unique_violation then
      raise exception using errcode = '23505', message = 'FINANCE_DOCUMENT_EXISTS';
  end;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'finance_document_type.saved', 'finance_document_type', saved::text,
    jsonb_build_object('applicant_type', target_applicant_type, 'name', target_name, 'required', target_required,
      'active', target_active));
  return jsonb_build_object('id', saved);
end;
$$;
revoke all on function public.save_finance_document_type(uuid, bigint, text, text, boolean, integer, boolean) from public, anon;
grant execute on function public.save_finance_document_type(uuid, bigint, text, text, boolean, integer, boolean) to authenticated;
