-- Customer Relationship desk work (owner plan 2026-12-16). Every change goes through these functions:
-- customer_care.manage, the branch, and -- for anyone below Customer Relationship Manager -- the call
-- or case must be theirs. The manager of the department a complaint was sent to can only reply.
-- A stale version is refused with PT409. Each change is written to the timeline and audit_logs; the
-- steps a customer cares about also reach the Customer 360 timeline.
--
--   update_care_call_work        take / release / assign / note / reschedule / skip / reopen
--   assign_care_calls            bulk assign (Manager)
--   record_care_call             the outcome: not reachable (try again), or spoke with answers and a
--                                score; unhappy -> a complaint opens, tied to the call
--   send_care_feedback_link      the feedback form link for the car (one per delivery), from the CRM
--   open_care_case               a complaint or query
--   update_care_case_work        take / release / assign / note / follow-up / priority / recall / reopen
--   assign_care_cases            bulk assign (Manager)
--   send_care_case_to_department the department's manager is asked to act and reply
--   reply_care_case_department   the department manager replies; "done from our side" returns it
--   resolve_care_case            resolution + the customer confirmed they are satisfied
--   close_care_case              resolved -> closed; the Manager can close an open case with a reason
--   save_customer_relationship_settings   Manager

-- ------------------------------------------------------------------ shared
create or replace function app_private.lock_care_call(
  target_call_id uuid, expected_version bigint, organization uuid, require_owner boolean default true
)
returns public.care_calls
language plpgsql
security definer
set search_path = ''
as $$
declare
  call_row public.care_calls%rowtype;
begin
  select * into call_row from public.care_calls
  where id = target_call_id and organization_id = organization for update;
  if not found or not app_private.can_access_branch(organization, call_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'CARE_CALL_NOT_FOUND';
  end if;
  if expected_version is not null and call_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'CARE_CALL_VERSION_CONFLICT';
  end if;
  if require_owner and not app_private.is_care_lead(organization)
     and call_row.assigned_user_id is distinct from auth.uid() then
    raise exception using errcode = '42501', message = 'CARE_CALL_NOT_YOURS';
  end if;
  return call_row;
end;
$$;
revoke all on function app_private.lock_care_call(uuid, bigint, uuid, boolean) from public, anon, authenticated;

create or replace function app_private.lock_care_case(
  target_case_id uuid, expected_version bigint, organization uuid, require_owner boolean default true
)
returns public.customer_care_cases
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.customer_care_cases%rowtype;
begin
  select * into case_row from public.customer_care_cases
  where id = target_case_id and organization_id = organization and deleted_at is null for update;
  if not found or not app_private.can_access_branch(organization, case_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'CUSTOMER_CARE_CASE_NOT_FOUND';
  end if;
  if expected_version is not null and case_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'CUSTOMER_CARE_VERSION_CONFLICT';
  end if;
  if require_owner and not app_private.is_care_lead(organization)
     and case_row.assigned_user_id is distinct from auth.uid() then
    raise exception using errcode = '42501', message = 'CUSTOMER_CARE_CASE_NOT_YOURS';
  end if;
  return case_row;
end;
$$;
revoke all on function app_private.lock_care_case(uuid, bigint, uuid, boolean) from public, anon, authenticated;

create or replace function app_private.care_audit(
  target_organization_id uuid, target_branch_id uuid, target_resource_type text, target_resource_id uuid,
  target_action text, target_metadata jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (target_organization_id, auth.uid(), target_resource_type || '.' || target_action, target_resource_type,
    target_resource_id::text, target_branch_id, coalesce(target_metadata, '{}'::jsonb));
$$;
revoke all on function app_private.care_audit(uuid, uuid, text, uuid, text, jsonb) from public, anon, authenticated;

create or replace function app_private.care_call_result(target_call_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('id', id, 'status', status, 'version', version, 'call_number', call_number,
    'assigned_user_id', assigned_user_id, 'due_on', due_on, 'case_id', case_id, 'unhappy', unhappy)
  from public.care_calls where id = target_call_id;
$$;
revoke all on function app_private.care_call_result(uuid) from public, anon, authenticated;

create or replace function app_private.care_case_result(target_case_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('id', id, 'status', status, 'version', version, 'case_number', case_number,
    'assigned_user_id', assigned_user_id, 'sla_due_at', sla_due_at)
  from public.customer_care_cases where id = target_case_id;
$$;
revoke all on function app_private.care_case_result(uuid) from public, anon, authenticated;

-- A step the customer's history should show.
create or replace function app_private.care_customer_step(
  target_organization_id uuid, target_customer_id uuid, target_kind text, target_title text, target_detail text,
  target_metadata jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.activities (organization_id, customer_id, activity_type, actor_id, metadata)
  values (target_organization_id, target_customer_id, 'CUSTOMER_CARE_' || target_kind, auth.uid(),
    coalesce(target_metadata, '{}'::jsonb) || jsonb_build_object('title', target_title, 'detail', target_detail));
$$;
revoke all on function app_private.care_customer_step(uuid, uuid, text, text, text, jsonb) from public, anon, authenticated;

-- ------------------------------------------------------------------ calls
create or replace function public.update_care_call_work(
  target_call_id uuid,
  expected_version bigint,
  target_action text,
  target_note text default null,
  target_assignee uuid default null,
  target_due_on date default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  lead boolean := app_private.is_care_lead(organization);
  call_row public.care_calls%rowtype;
  note text := nullif(btrim(coalesce(target_note, '')), '');
  today date := (now() at time zone 'Asia/Kolkata')::date;
  event_name text;
  assignee_name text;
  customer_name text;
begin
  if target_action not in ('TAKE', 'RELEASE', 'ASSIGN', 'NOTE', 'RESCHEDULE', 'SKIP', 'REOPEN')
     or char_length(coalesce(note, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_CARE_CALL_ACTION';
  end if;
  call_row := app_private.lock_care_call(target_call_id, expected_version, organization,
    target_action in ('NOTE', 'RESCHEDULE', 'SKIP'));
  if target_action <> 'REOPEN' and call_row.status <> 'DUE' then
    raise exception using errcode = '23514', message = 'CARE_CALL_CLOSED';
  end if;

  if target_action = 'TAKE' then
    if call_row.assigned_user_id is not null and call_row.assigned_user_id <> auth.uid() then
      raise exception using errcode = 'PT409', message = 'CARE_CALL_ALREADY_TAKEN';
    end if;
    update public.care_calls set assigned_user_id = auth.uid(), claimed_at = now(),
      version = version + 1, updated_at = now() where id = call_row.id;
    event_name := 'taken';
  elsif target_action = 'RELEASE' then
    if call_row.assigned_user_id is distinct from auth.uid() and not lead then
      raise exception using errcode = '42501', message = 'CARE_CALL_NOT_YOURS';
    end if;
    update public.care_calls set assigned_user_id = null, claimed_at = null,
      version = version + 1, updated_at = now() where id = call_row.id;
    event_name := 'released';
  elsif target_action = 'ASSIGN' then
    if not lead then
      raise exception using errcode = '42501', message = 'CUSTOMER_RELATIONSHIP_LEAD_REQUIRED';
    end if;
    if target_assignee is null or not exists (
      select 1 from app_private.care_desk_users(organization, call_row.branch_id) person where person = target_assignee) then
      raise exception using errcode = '22023', message = 'CARE_ASSIGNEE_INVALID';
    end if;
    update public.care_calls set assigned_user_id = target_assignee, claimed_at = now(),
      version = version + 1, updated_at = now() where id = call_row.id;
    select full_name into assignee_name from public.profiles where id = target_assignee;
    select full_name into customer_name from public.customers where id = call_row.customer_id;
    note := coalesce(note || ' · ', '') || 'to ' || assignee_name;
    event_name := 'assigned';
    perform app_private.notify_customer_relationship(organization, array[target_assignee], 'call_assigned',
      'Call assigned to you',
      app_private.care_call_type_label(call_row.call_type) || ' · ' || coalesce(customer_name, 'customer')
        || ', due ' || to_char(call_row.due_on, 'DD Mon'),
      'care_call', call_row.id, 'assigned:' || (call_row.version + 1));
  elsif target_action = 'RESCHEDULE' then
    if target_due_on is null or target_due_on < today or target_due_on > today + 60 then
      raise exception using errcode = '22023', message = 'INVALID_CARE_CALL_DATE';
    end if;
    update public.care_calls set due_on = target_due_on, version = version + 1, updated_at = now()
    where id = call_row.id;
    event_name := 'rescheduled';
    note := coalesce(note || ' · ', '') || 'to ' || to_char(target_due_on, 'DD Mon');
  elsif target_action = 'SKIP' then
    if note is null then
      raise exception using errcode = '22023', message = 'CARE_REASON_REQUIRED';
    end if;
    update public.care_calls set status = 'SKIPPED', skip_reason = left(note, 300), done_at = now(), done_by = auth.uid(),
      version = version + 1, updated_at = now() where id = call_row.id;
    event_name := 'skipped';
  elsif target_action = 'REOPEN' then
    if not lead then
      raise exception using errcode = '42501', message = 'CUSTOMER_RELATIONSHIP_LEAD_REQUIRED';
    end if;
    if call_row.status not in ('UNREACHABLE', 'SKIPPED') then
      raise exception using errcode = '23514', message = 'CARE_CALL_NOT_CLOSED';
    end if;
    update public.care_calls set status = 'DUE', due_on = greatest(coalesce(target_due_on, today), today),
      attempts = 0, skip_reason = null, done_at = null, done_by = null,
      version = version + 1, updated_at = now() where id = call_row.id;
    event_name := 'reopened';
  else
    if note is null then
      raise exception using errcode = '22023', message = 'CARE_NOTE_REQUIRED';
    end if;
    update public.care_calls set version = version + 1, updated_at = now() where id = call_row.id;
    event_name := 'note';
  end if;

  perform app_private.log_care_event(organization, null, call_row.id, event_name, call_row.status,
    (select status from public.care_calls where id = call_row.id), note,
    jsonb_build_object('assignee', target_assignee, 'due_on', target_due_on));
  perform app_private.care_audit(organization, call_row.branch_id, 'care_call', call_row.id, event_name,
    jsonb_build_object('note', note, 'assignee', target_assignee, 'due_on', target_due_on));
  return app_private.care_call_result(call_row.id);
end;
$$;
revoke all on function public.update_care_call_work(uuid, bigint, text, text, uuid, date) from public, anon;
grant execute on function public.update_care_call_work(uuid, bigint, text, text, uuid, date) to authenticated;

create or replace function public.assign_care_calls(target_call_ids uuid[], target_assignee uuid, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  call_row public.care_calls%rowtype;
  assigned integer := 0;
  skipped integer := 0;
begin
  if not app_private.is_care_lead(organization) then
    raise exception using errcode = '42501', message = 'CUSTOMER_RELATIONSHIP_LEAD_REQUIRED';
  end if;
  if target_call_ids is null or cardinality(target_call_ids) = 0 or cardinality(target_call_ids) > 100 then
    raise exception using errcode = '22023', message = 'INVALID_CARE_CALL_ACTION';
  end if;
  for call_row in
    select * from public.care_calls where id = any(target_call_ids) and organization_id = organization
    order by id for update
  loop
    if not app_private.can_access_branch(organization, call_row.branch_id) or call_row.status <> 'DUE'
       or not exists (select 1 from app_private.care_desk_users(organization, call_row.branch_id) person
                      where person = target_assignee) then
      skipped := skipped + 1;
      continue;
    end if;
    perform public.update_care_call_work(call_row.id, call_row.version, 'ASSIGN', target_note, target_assignee);
    assigned := assigned + 1;
  end loop;
  return jsonb_build_object('assigned', assigned, 'skipped', skipped);
end;
$$;
revoke all on function public.assign_care_calls(uuid[], uuid, text) from public, anon;
grant execute on function public.assign_care_calls(uuid[], uuid, text) to authenticated;

-- ------------------------------------------------------------------ open a case
-- target_complaint: {case_type, category, department, priority, subject, description, channel}
create or replace function app_private.open_care_case_row(
  organization uuid, target_customer_id uuid, target_booking_id uuid, target_branch_id uuid,
  target_complaint jsonb, target_source_call_id uuid, target_assignee uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_type text := upper(coalesce(nullif(btrim(target_complaint->>'case_type'), ''), 'COMPLAINT'));
  category text := nullif(btrim(coalesce(target_complaint->>'category', '')), '');
  department text := nullif(upper(btrim(coalesce(target_complaint->>'department', ''))), '');
  priority text := upper(coalesce(nullif(btrim(target_complaint->>'priority'), ''), 'NORMAL'));
  subject text := btrim(coalesce(target_complaint->>'subject', ''));
  description text := btrim(coalesce(target_complaint->>'description', ''));
  channel text := upper(coalesce(nullif(btrim(target_complaint->>'channel'), ''), 'CALL'));
  case_id uuid;
begin
  if case_type not in ('COMPLAINT', 'DOCUMENTATION_QUERY', 'SALES_EXPERIENCE', 'OTHER')
     or priority not in ('LOW', 'NORMAL', 'HIGH', 'URGENT')
     or (department is not null and department not in ('SALES', 'FINANCE', 'INSURANCE', 'RTO', 'DELIVERY',
         'EXCHANGE', 'INVENTORY', 'ACCESSORIES'))
     or channel not in ('CALL', 'WALK_IN', 'WHATSAPP', 'EMAIL', 'FEEDBACK_FORM', 'FOLLOWUP_CALL', 'SOCIAL', 'OTHER')
     or char_length(subject) not between 3 and 180 or char_length(description) not between 5 and 4000
     or (category is not null and char_length(category) not between 2 and 80) then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_CARE_INPUT';
  end if;
  insert into public.customer_care_cases (organization_id, branch_id, customer_id, booking_id, case_type, priority,
    status, subject, description, sla_due_at, created_by, category, channel, department, assigned_user_id,
    claimed_at, source_call_id)
  values (organization, target_branch_id, target_customer_id, target_booking_id, case_type, priority,
    case when target_assignee is null then 'NEW' else 'IN_PROGRESS' end, subject, description,
    app_private.care_deadline(organization, priority), auth.uid(),
    coalesce(category, case case_type when 'COMPLAINT' then 'Service or experience'
                                      when 'DOCUMENTATION_QUERY' then 'Documents'
                                      when 'SALES_EXPERIENCE' then 'Sales experience' else 'Other' end),
    channel, department, target_assignee, case when target_assignee is not null then now() end, target_source_call_id)
  returning id into case_id;
  -- The complaints register (Business Owner and Sales readers) keeps one row per complaint.
  if case_type in ('COMPLAINT', 'SALES_EXPERIENCE') then
    insert into public.complaints (organization_id, branch_id, customer_id, booking_id, assigned_user_id, category,
      description, priority, status, customer_case_id)
    values (organization, target_branch_id, target_customer_id, target_booking_id, target_assignee,
      coalesce(category, 'Service or experience'), left(subject || ': ' || description, 4000), priority, 'OPEN', case_id)
    on conflict do nothing;
  end if;
  return case_id;
end;
$$;
revoke all on function app_private.open_care_case_row(uuid, uuid, uuid, uuid, jsonb, uuid, uuid) from public, anon, authenticated;

create or replace function public.open_care_case(
  target_customer_id uuid,
  target_booking_id uuid,
  target_case jsonb,
  target_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  booking_row public.bookings%rowtype;
  branch uuid;
  case_id uuid;
  existing uuid;
begin
  if target_request_id is null or target_customer_id is null or target_case is null
     or jsonb_typeof(target_case) <> 'object' then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_CARE_INPUT';
  end if;
  select a.resource_id::uuid into existing from public.audit_logs a
  where a.organization_id = organization and a.action = 'customer_care_case.opened'
    and a.request_id = target_request_id and a.actor_id = auth.uid();
  if existing is not null then
    return app_private.care_case_result(existing) || jsonb_build_object('replayed', true);
  end if;
  if not app_private.can_access_customer(organization, target_customer_id) then
    raise exception using errcode = 'P0002', message = 'CUSTOMER_NOT_FOUND';
  end if;
  if target_booking_id is not null then
    select * into booking_row from public.bookings
    where id = target_booking_id and organization_id = organization and customer_id = target_customer_id
      and deleted_at is null;
    if not found then
      raise exception using errcode = 'P0002', message = 'CUSTOMER_CARE_BOOKING_NOT_FOUND';
    end if;
    branch := booking_row.branch_id;
  else
    branch := (app_private.care_customer_home(organization, target_customer_id)).branch_id;
  end if;
  if branch is null then
    raise exception using errcode = '23514', message = 'CUSTOMER_CARE_NEEDS_BOOKING';
  end if;
  if not app_private.can_access_branch(organization, branch) then
    raise exception using errcode = '42501', message = 'CUSTOMER_CARE_SCOPE_DENIED';
  end if;
  case_id := app_private.open_care_case_row(organization, target_customer_id, target_booking_id, branch,
    target_case, null, auth.uid());
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata, request_id)
  values (organization, auth.uid(), 'customer_care_case.opened', 'customer_care_case', case_id::text, branch,
    target_case, target_request_id);
  return app_private.care_case_result(case_id);
end;
$$;
revoke all on function public.open_care_case(uuid, uuid, jsonb, uuid) from public, anon;
grant execute on function public.open_care_case(uuid, uuid, jsonb, uuid) to authenticated;

-- ------------------------------------------------------------------ record a call
-- target_outcome: SPOKE, NOT_REACHABLE, SWITCHED_OFF, CALL_BACK, WRONG_NUMBER, DECLINED.
-- target_answers: {code: 'YES'|'NO'|1-5|'text'}. target_complaint (optional): opens a complaint even
-- when the call was not unhappy; an unhappy call always opens one.
create or replace function public.record_care_call(
  target_call_id uuid,
  expected_version bigint,
  target_outcome text,
  target_answers jsonb default '{}'::jsonb,
  target_score integer default null,
  target_remarks text default null,
  target_complaint jsonb default null,
  target_callback_on date default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  call_row public.care_calls%rowtype;
  settings public.customer_relationship_settings%rowtype;
  note_text text := nullif(btrim(coalesce(target_remarks, '')), '');
  answers jsonb := coalesce(target_answers, '{}'::jsonb);
  today date := (now() at time zone 'Asia/Kolkata')::date;
  question record;
  answer jsonb;
  clean jsonb := '{}'::jsonb;
  unhappy_reasons text[] := '{}';
  is_unhappy boolean := false;
  after_delivery boolean;
  opened_case uuid;
  next_status text;
  complaint jsonb;
begin
  if target_outcome not in ('SPOKE', 'NOT_REACHABLE', 'SWITCHED_OFF', 'CALL_BACK', 'WRONG_NUMBER', 'DECLINED')
     or jsonb_typeof(answers) <> 'object' or char_length(coalesce(note_text, '')) > 2000
     or (target_score is not null and target_score not between 1 and 10)
     or (target_complaint is not null and jsonb_typeof(target_complaint) <> 'object')
     or (target_callback_on is not null and (target_callback_on < today or target_callback_on > today + 30)) then
    raise exception using errcode = '22023', message = 'INVALID_CARE_CALL_OUTCOME';
  end if;
  call_row := app_private.lock_care_call(target_call_id, expected_version, organization, true);
  if call_row.status <> 'DUE' then
    raise exception using errcode = '23514', message = 'CARE_CALL_CLOSED';
  end if;
  select * into settings from public.customer_relationship_settings where organization_id = organization;
  after_delivery := call_row.call_type in ('DAY_1', 'DAY_7', 'DAY_30');

  if target_outcome in ('NOT_REACHABLE', 'SWITCHED_OFF', 'CALL_BACK') then
    next_status := case when target_outcome <> 'CALL_BACK' and call_row.attempts + 1 >= settings.max_attempts
                        then 'UNREACHABLE' else 'DUE' end;
    update public.care_calls
    set attempts = attempts + 1, last_attempt_at = now(), last_outcome = target_outcome,
        remarks = coalesce(note_text, care_calls.remarks),
        due_on = case when next_status = 'DUE' then coalesce(target_callback_on, greatest(due_on, today) + 1) else due_on end,
        status = next_status,
        done_at = case when next_status = 'UNREACHABLE' then now() end,
        done_by = case when next_status = 'UNREACHABLE' then auth.uid() end,
        version = version + 1, updated_at = now()
    where id = call_row.id;
    perform app_private.log_care_event(organization, null, call_row.id,
      case when next_status = 'UNREACHABLE' then 'unreachable' else 'attempt' end, call_row.status, next_status,
      initcap(replace(lower(target_outcome), '_', ' ')) || coalesce(' · ' || note_text, ''),
      jsonb_build_object('attempt', call_row.attempts + 1, 'outcome', target_outcome));
  elsif target_outcome in ('WRONG_NUMBER', 'DECLINED') then
    next_status := case when target_outcome = 'WRONG_NUMBER' then 'UNREACHABLE' else 'SKIPPED' end;
    update public.care_calls
    set attempts = attempts + 1, last_attempt_at = now(), last_outcome = target_outcome, status = next_status,
        remarks = coalesce(note_text, care_calls.remarks),
        skip_reason = case when target_outcome = 'DECLINED' then 'Customer did not want to talk' end,
        done_at = now(), done_by = auth.uid(), version = version + 1, updated_at = now()
    where id = call_row.id;
    perform app_private.log_care_event(organization, null, call_row.id,
      case when target_outcome = 'WRONG_NUMBER' then 'unreachable' else 'skipped' end, call_row.status, next_status,
      case when target_outcome = 'WRONG_NUMBER' then 'Wrong number' else 'Customer did not want to talk' end
        || coalesce(' · ' || note_text, ''), jsonb_build_object('outcome', target_outcome));
  else
    -- Spoke to the customer: every question answered (text optional), the score on calls after delivery.
    for question in
      select q.code, q.label, q.answer_type, q.unhappy_answer from public.care_call_questions q
      where q.organization_id = organization and q.call_type = call_row.call_type and q.active
      order by q.sort_order
    loop
      answer := answers -> question.code;
      if question.answer_type = 'YES_NO' then
        if answer is null or jsonb_typeof(answer) <> 'string' or answer #>> '{}' not in ('YES', 'NO') then
          if after_delivery then
            raise exception using errcode = '22023', message = 'CARE_CALL_ANSWERS_REQUIRED';
          end if;
          continue;
        end if;
        if question.unhappy_answer is not null and answer #>> '{}' = question.unhappy_answer then
          unhappy_reasons := unhappy_reasons || question.label;
        end if;
      elsif question.answer_type = 'RATING' then
        if answer is null or jsonb_typeof(answer) <> 'number' or (answer #>> '{}')::numeric not in (1, 2, 3, 4, 5) then
          if after_delivery then
            raise exception using errcode = '22023', message = 'CARE_CALL_ANSWERS_REQUIRED';
          end if;
          continue;
        end if;
        if (answer #>> '{}')::numeric <= 2 then
          unhappy_reasons := unhappy_reasons || (question.label || ': ' || (answer #>> '{}') || '/5');
        end if;
      else
        if answer is null or jsonb_typeof(answer) <> 'string' or btrim(answer #>> '{}') = '' then
          continue;
        end if;
        if char_length(answer #>> '{}') > 500 then
          raise exception using errcode = '22023', message = 'INVALID_CARE_CALL_OUTCOME';
        end if;
        answer := to_jsonb(btrim(answer #>> '{}'));
      end if;
      clean := clean || jsonb_build_object(question.code, answer);
    end loop;
    if after_delivery and target_score is null then
      raise exception using errcode = '22023', message = 'CARE_CALL_SCORE_REQUIRED';
    end if;
    if target_score is not null and target_score <= settings.low_score then
      unhappy_reasons := ('Score ' || target_score || '/10') || unhappy_reasons;
    end if;
    is_unhappy := cardinality(unhappy_reasons) > 0;

    update public.care_calls
    set attempts = attempts + 1, last_attempt_at = now(), last_outcome = 'SPOKE', status = 'DONE',
        answers = clean, score = target_score, unhappy = is_unhappy, remarks = note_text,
        done_at = now(), done_by = auth.uid(), version = version + 1, updated_at = now()
    where id = call_row.id;
    perform app_private.log_care_event(organization, null, call_row.id, 'done', call_row.status, 'DONE',
      coalesce('Score ' || target_score || '/10', 'Spoke to the customer')
        || case when is_unhappy then ' · not satisfied' else '' end || coalesce(' · ' || note_text, ''),
      jsonb_build_object('score', target_score, 'unhappy', is_unhappy, 'reasons', to_jsonb(unhappy_reasons)));
    perform app_private.care_customer_step(organization, call_row.customer_id, 'CALL_DONE',
      app_private.care_call_type_label(call_row.call_type),
      coalesce('Score ' || target_score || '/10', 'Spoke to the customer')
        || case when is_unhappy then ' · not satisfied' else '' end,
      jsonb_build_object('call_id', call_row.id, 'call_number', call_row.call_number, 'score', target_score));

    -- Not satisfied, or something to look into: a complaint, tied to the call, owned by whoever called.
    if is_unhappy or target_complaint is not null then
      complaint := jsonb_build_object(
        'case_type', 'COMPLAINT',
        'category', coalesce(nullif(btrim(target_complaint->>'category'), ''),
                             case when is_unhappy then 'Not satisfied on follow-up call' else 'Raised on follow-up call' end),
        'department', target_complaint->>'department',
        'priority', coalesce(nullif(btrim(target_complaint->>'priority'), ''), case when is_unhappy then 'HIGH' else 'NORMAL' end),
        'subject', coalesce(nullif(btrim(target_complaint->>'subject'), ''),
                            left(app_private.care_call_type_label(call_row.call_type) || ': customer not satisfied', 180)),
        'description', left(coalesce(nullif(btrim(target_complaint->>'description'), ''), '')
                            || case when cardinality(unhappy_reasons) > 0
                                    then case when coalesce(btrim(target_complaint->>'description'), '') <> '' then E'\n' else '' end
                                         || 'From the call: ' || array_to_string(unhappy_reasons, '; ') || '.' else '' end
                            || coalesce(E'\nRemarks: ' || note_text, ''), 4000),
        'channel', 'FOLLOWUP_CALL');
      if char_length(btrim(complaint->>'description')) < 5 then
        complaint := complaint || jsonb_build_object('description', 'Raised on ' || app_private.care_call_type_label(call_row.call_type) || '.');
      end if;
      opened_case := app_private.open_care_case_row(organization, call_row.customer_id, call_row.booking_id,
        call_row.branch_id, complaint, call_row.id, auth.uid());
      update public.care_calls set case_id = opened_case where id = call_row.id;
      perform app_private.log_care_event(organization, null, call_row.id, 'complaint_opened', 'DONE', 'DONE',
        (select case_number from public.customer_care_cases where id = opened_case), jsonb_build_object('case_id', opened_case));
    end if;
  end if;

  perform app_private.care_audit(organization, call_row.branch_id, 'care_call', call_row.id, 'recorded',
    jsonb_build_object('outcome', target_outcome, 'score', target_score, 'unhappy', is_unhappy, 'case_id', opened_case));
  return app_private.care_call_result(call_row.id);
end;
$$;
revoke all on function public.record_care_call(uuid, bigint, text, jsonb, integer, text, jsonb, date) from public, anon;
grant execute on function public.record_care_call(uuid, bigint, text, jsonb, integer, text, jsonb, date) to authenticated;

-- ------------------------------------------------------------------ feedback link
-- The feedback form for the car (one request per delivery, the one Delivery may already have made).
-- Returns the token; the link is shared by WhatsApp or SMS from the desk, or handed over (MANUAL).
create or replace function public.send_care_feedback_link(target_call_id uuid, expected_version bigint, target_channel text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  call_row public.care_calls%rowtype;
  feedback_row public.feedback_requests%rowtype;
  send_channel text := upper(btrim(coalesce(target_channel, '')));
  token text;
begin
  if send_channel not in ('WHATSAPP', 'SMS', 'EMAIL', 'MANUAL') then
    raise exception using errcode = '22023', message = 'INVALID_FEEDBACK_CHANNEL';
  end if;
  call_row := app_private.lock_care_call(target_call_id, expected_version, organization, true);
  if call_row.booking_id is null or call_row.call_type not in ('DAY_1', 'DAY_7', 'DAY_30') then
    raise exception using errcode = '23514', message = 'CARE_FEEDBACK_NEEDS_DELIVERY';
  end if;
  if call_row.delivery_case_id is not null then
    select * into feedback_row from public.feedback_requests
    where organization_id = organization and delivery_case_id = call_row.delivery_case_id for update;
  end if;
  if feedback_row.id is null then
    select * into feedback_row from public.feedback_requests
    where organization_id = organization and booking_id = call_row.booking_id and lead_id is null
    order by created_at desc limit 1 for update;
  end if;
  if feedback_row.id is not null and feedback_row.status = 'COMPLETED' then
    raise exception using errcode = '23514', message = 'FEEDBACK_ALREADY_COMPLETED';
  end if;
  if feedback_row.id is null then
    insert into public.feedback_requests (organization_id, branch_id, customer_id, booking_id, delivery_case_id,
      channel, status, requested_by)
    values (organization, call_row.branch_id, call_row.customer_id, call_row.booking_id, call_row.delivery_case_id,
      send_channel, 'PENDING', auth.uid())
    returning * into feedback_row;
  end if;
  -- Reissuing replaces the old token, so a forwarded old link stops working.
  token := encode(extensions.gen_random_bytes(32), 'hex');
  update public.feedback_requests
  set public_token = token, token_expires_at = now() + interval '30 days', channel = send_channel,
      status = 'SENT', sent_at = now(), requested_by = coalesce(requested_by, auth.uid()),
      version = coalesce(version, 0) + 1, updated_at = now()
  where id = feedback_row.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (organization, auth.uid(), 'feedback_request.link_issued', 'feedback_request', feedback_row.id::text,
    call_row.branch_id, jsonb_build_object('valid_days', 30, 'channel', send_channel, 'care_call_id', call_row.id));
  update public.care_calls set feedback_request_id = feedback_row.id, feedback_sent_at = now(),
    feedback_channel = send_channel, version = version + 1, updated_at = now()
  where id = call_row.id;
  perform app_private.log_care_event(organization, null, call_row.id, 'feedback_sent', call_row.status, call_row.status,
    'Feedback link ' || case send_channel when 'MANUAL' then 'shared by hand'
      when 'WHATSAPP' then 'shared on WhatsApp' when 'SMS' then 'shared by SMS' else 'shared by email' end, '{}'::jsonb);
  perform app_private.care_audit(organization, call_row.branch_id, 'care_call', call_row.id, 'feedback_sent',
    jsonb_build_object('feedback_id', feedback_row.id, 'channel', send_channel));
  return app_private.care_call_result(call_row.id) || jsonb_build_object('feedback_id', feedback_row.id, 'token', token);
end;
$$;
revoke all on function public.send_care_feedback_link(uuid, bigint, text) from public, anon;
grant execute on function public.send_care_feedback_link(uuid, bigint, text) to authenticated;

-- ------------------------------------------------------------------ case work
create or replace function public.update_care_case_work(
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
  organization uuid := app_private.care_actor_org('customer_care.manage');
  lead boolean := app_private.is_care_lead(organization);
  case_row public.customer_care_cases%rowtype;
  note text := nullif(btrim(coalesce(target_note, '')), '');
  event_name text;
  assignee_name text;
  customer_name text;
  open_statuses text[] := array['NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT'];
begin
  if target_action not in ('TAKE', 'RELEASE', 'ASSIGN', 'NOTE', 'FOLLOWUP', 'PRIORITY', 'RECALL', 'REOPEN')
     or char_length(coalesce(note, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_CARE_ACTION';
  end if;
  case_row := app_private.lock_care_case(target_case_id, expected_version, organization,
    target_action in ('NOTE', 'FOLLOWUP', 'PRIORITY', 'RECALL', 'REOPEN'));
  if target_action not in ('NOTE', 'REOPEN') and not case_row.status = any(open_statuses) then
    raise exception using errcode = '23514', message = 'CUSTOMER_CARE_CASE_CLOSED';
  end if;

  if target_action = 'TAKE' then
    if case_row.assigned_user_id is not null and case_row.assigned_user_id <> auth.uid() then
      raise exception using errcode = 'PT409', message = 'CUSTOMER_CARE_CASE_ALREADY_TAKEN';
    end if;
    update public.customer_care_cases
    set assigned_user_id = auth.uid(), claimed_at = now(),
        status = case when status = 'NEW' then 'IN_PROGRESS' else status end,
        first_contacted_at = first_contacted_at, version = version + 1, updated_at = now()
    where id = case_row.id;
    event_name := 'taken';
  elsif target_action = 'RELEASE' then
    if case_row.assigned_user_id is distinct from auth.uid() and not lead then
      raise exception using errcode = '42501', message = 'CUSTOMER_CARE_CASE_NOT_YOURS';
    end if;
    update public.customer_care_cases
    set assigned_user_id = null, claimed_at = null,
        status = case when status = 'IN_PROGRESS' then 'NEW' else status end,
        version = version + 1, updated_at = now()
    where id = case_row.id;
    event_name := 'released';
  elsif target_action = 'ASSIGN' then
    if not lead then
      raise exception using errcode = '42501', message = 'CUSTOMER_RELATIONSHIP_LEAD_REQUIRED';
    end if;
    if target_assignee is null or not exists (
      select 1 from app_private.care_desk_users(organization, case_row.branch_id) person where person = target_assignee) then
      raise exception using errcode = '22023', message = 'CARE_ASSIGNEE_INVALID';
    end if;
    update public.customer_care_cases
    set assigned_user_id = target_assignee, claimed_at = now(),
        status = case when status = 'NEW' then 'IN_PROGRESS' else status end,
        version = version + 1, updated_at = now()
    where id = case_row.id;
    select full_name into assignee_name from public.profiles where id = target_assignee;
    select full_name into customer_name from public.customers where id = case_row.customer_id;
    note := coalesce(note || ' · ', '') || 'to ' || assignee_name;
    event_name := 'assigned';
    perform app_private.notify_customer_relationship(organization, array[target_assignee], 'case_assigned',
      'Customer case assigned to you',
      case_row.case_number || ' · ' || coalesce(customer_name, 'customer') || ': ' || case_row.subject,
      'customer_care_case', case_row.id, 'assigned:' || (case_row.version + 1));
  elsif target_action = 'FOLLOWUP' then
    if target_followup_at is not null and (target_followup_at < now() - interval '1 day' or target_followup_at > now() + interval '90 days') then
      raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_CARE_FOLLOWUP';
    end if;
    update public.customer_care_cases set next_followup_at = target_followup_at, followup_note = left(note, 500),
      version = version + 1, updated_at = now() where id = case_row.id;
    event_name := case when target_followup_at is null then 'followup_cleared' else 'followup_set' end;
  elsif target_action = 'PRIORITY' then
    if target_priority is null or target_priority not in ('LOW', 'NORMAL', 'HIGH', 'URGENT') then
      raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_CARE_ACTION';
    end if;
    -- A higher priority brings the deadline forward; a lower one never pushes it back.
    update public.customer_care_cases
    set priority = target_priority,
        sla_due_at = least(sla_due_at, app_private.care_deadline(organization, target_priority, created_at)),
        version = version + 1, updated_at = now()
    where id = case_row.id;
    event_name := 'priority';
    note := coalesce(note || ' · ', '') || initcap(lower(target_priority));
  elsif target_action = 'RECALL' then
    if case_row.status <> 'WITH_DEPARTMENT' then
      raise exception using errcode = '23514', message = 'CUSTOMER_CARE_NOT_WITH_DEPARTMENT';
    end if;
    update public.customer_care_cases set status = 'IN_PROGRESS', version = version + 1, updated_at = now()
    where id = case_row.id;
    event_name := 'recalled';
  elsif target_action = 'REOPEN' then
    if case_row.status not in ('RESOLVED', 'CLOSED') then
      raise exception using errcode = '23514', message = 'CUSTOMER_CARE_CASE_NOT_CLOSED';
    end if;
    if note is null then
      raise exception using errcode = '22023', message = 'CARE_REASON_REQUIRED';
    end if;
    update public.customer_care_cases
    set status = 'IN_PROGRESS', assigned_user_id = coalesce(assigned_user_id, auth.uid()),
        resolved_at = null, resolved_by = null, closed_at = null, closed_by = null, close_reason = null,
        root_cause = null, corrective_action = null,
        customer_confirmed = null, reopened_count = reopened_count + 1,
        sla_due_at = app_private.care_deadline(organization, priority), deadline_breached_at = null,
        escalated_at = null, escalation_id = null,
        version = version + 1, updated_at = now()
    where id = case_row.id;
    update public.complaints set status = 'OPEN', updated_at = now(), version = version + 1
    where customer_case_id = case_row.id;
    event_name := 'reopened';
    perform app_private.care_customer_step(organization, case_row.customer_id, 'CASE_REOPENED',
      'Customer case reopened', case_row.case_number || ': ' || note,
      jsonb_build_object('case_id', case_row.id, 'case_number', case_row.case_number));
  else
    if note is null then
      raise exception using errcode = '22023', message = 'CARE_NOTE_REQUIRED';
    end if;
    update public.customer_care_cases set version = version + 1, updated_at = now() where id = case_row.id;
    event_name := 'note';
  end if;

  perform app_private.log_care_event(organization, case_row.id, null, event_name, case_row.status,
    (select status from public.customer_care_cases where id = case_row.id), note,
    jsonb_build_object('assignee', target_assignee, 'followup_at', target_followup_at));
  perform app_private.care_audit(organization, case_row.branch_id, 'customer_care_case', case_row.id, event_name,
    jsonb_build_object('note', note, 'assignee', target_assignee, 'followup_at', target_followup_at,
      'priority', target_priority));
  return app_private.care_case_result(case_row.id);
end;
$$;
revoke all on function public.update_care_case_work(uuid, bigint, text, text, uuid, timestamptz, text) from public, anon;
grant execute on function public.update_care_case_work(uuid, bigint, text, text, uuid, timestamptz, text) to authenticated;

create or replace function public.assign_care_cases(target_case_ids uuid[], target_assignee uuid, target_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  case_row public.customer_care_cases%rowtype;
  assigned integer := 0;
  skipped integer := 0;
begin
  if not app_private.is_care_lead(organization) then
    raise exception using errcode = '42501', message = 'CUSTOMER_RELATIONSHIP_LEAD_REQUIRED';
  end if;
  if target_case_ids is null or cardinality(target_case_ids) = 0 or cardinality(target_case_ids) > 100 then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_CARE_ACTION';
  end if;
  for case_row in
    select * from public.customer_care_cases
    where id = any(target_case_ids) and organization_id = organization and deleted_at is null
    order by id for update
  loop
    if not app_private.can_access_branch(organization, case_row.branch_id)
       or case_row.status not in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')
       or not exists (select 1 from app_private.care_desk_users(organization, case_row.branch_id) person
                      where person = target_assignee) then
      skipped := skipped + 1;
      continue;
    end if;
    perform public.update_care_case_work(case_row.id, case_row.version, 'ASSIGN', target_note, target_assignee);
    assigned := assigned + 1;
  end loop;
  return jsonb_build_object('assigned', assigned, 'skipped', skipped);
end;
$$;
revoke all on function public.assign_care_cases(uuid[], uuid, text) from public, anon;
grant execute on function public.assign_care_cases(uuid[], uuid, text) to authenticated;

-- ------------------------------------------------------------------ departments
create or replace function public.send_care_case_to_department(
  target_case_id uuid, expected_version bigint, target_department text, target_note text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  case_row public.customer_care_cases%rowtype;
  department_code text := upper(btrim(coalesce(target_department, '')));
  note text := nullif(btrim(coalesce(target_note, '')), '');
  managers uuid[];
  customer_name text;
begin
  if department_code not in ('SALES', 'FINANCE', 'INSURANCE', 'RTO', 'DELIVERY', 'EXCHANGE', 'INVENTORY', 'ACCESSORIES')
     or note is null or char_length(note) not between 5 and 2000 then
    raise exception using errcode = '22023', message = 'INVALID_CARE_DEPARTMENT_REQUEST';
  end if;
  case_row := app_private.lock_care_case(target_case_id, expected_version, organization, true);
  if case_row.status not in ('NEW', 'IN_PROGRESS') then
    raise exception using errcode = '23514', message = case when case_row.status = 'WITH_DEPARTMENT'
      then 'CUSTOMER_CARE_ALREADY_WITH_DEPARTMENT' else 'CUSTOMER_CARE_CASE_CLOSED' end;
  end if;
  managers := array(select app_private.care_department_managers(organization, case_row.branch_id, department_code));
  if cardinality(managers) = 0 then
    raise exception using errcode = '23514', message = 'CARE_DEPARTMENT_HAS_NO_MANAGER';
  end if;
  update public.customer_care_cases
  set status = 'WITH_DEPARTMENT', department = department_code,
      department_sent_at = now(), department_sent_by = auth.uid(), department_note = note,
      department_reply = null, department_replied_at = null, department_replied_by = null, department_done_at = null,
      assigned_user_id = coalesce(assigned_user_id, auth.uid()),
      claimed_at = coalesce(claimed_at, now()),
      version = version + 1, updated_at = now()
  where id = case_row.id;
  select full_name into customer_name from public.customers where id = case_row.customer_id;
  perform app_private.notify_customer_relationship(organization, managers, 'department_request',
    'Customer complaint for ' || app_private.care_department_label(department_code),
    case_row.case_number || ' · ' || coalesce(customer_name, 'customer') || ': ' || left(note, 160),
    'customer_care_case', case_row.id, 'department:' || (case_row.version + 1));
  perform app_private.log_care_event(organization, case_row.id, null, 'sent_to_department', case_row.status,
    'WITH_DEPARTMENT', app_private.care_department_label(department_code) || ': ' || note,
    jsonb_build_object('department', department_code));
  perform app_private.care_audit(organization, case_row.branch_id, 'customer_care_case', case_row.id,
    'sent_to_department', jsonb_build_object('department', department_code, 'note', note));
  return app_private.care_case_result(case_row.id);
end;
$$;
revoke all on function public.send_care_case_to_department(uuid, bigint, text, text) from public, anon;
grant execute on function public.send_care_case_to_department(uuid, bigint, text, text) to authenticated;

-- The department manager answers. "Done" (done from our side) hands the case back to the desk to call
-- the customer; otherwise the reply is an update and the case stays with the department.
create or replace function public.reply_care_case_department(
  target_case_id uuid, expected_version bigint, target_reply text, target_done boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid;
  case_row public.customer_care_cases%rowtype;
  reply text := nullif(btrim(coalesce(target_reply, '')), '');
  customer_name text;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  select profile_row.organization_id into organization from public.profiles profile_row
  where profile_row.id = auth.uid() and profile_row.active and profile_row.deleted_at is null;
  if reply is null or char_length(reply) not between 5 and 4000 or target_done is null then
    raise exception using errcode = '22023', message = 'INVALID_CARE_DEPARTMENT_REPLY';
  end if;
  select * into case_row from public.customer_care_cases
  where id = target_case_id and organization_id = organization and deleted_at is null for update;
  if not found or not app_private.is_care_department_manager(case_row) then
    raise exception using errcode = 'P0002', message = 'CUSTOMER_CARE_CASE_NOT_FOUND';
  end if;
  if case_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'CUSTOMER_CARE_VERSION_CONFLICT';
  end if;
  if case_row.status <> 'WITH_DEPARTMENT' then
    raise exception using errcode = '23514', message = 'CUSTOMER_CARE_NOT_WITH_DEPARTMENT';
  end if;
  update public.customer_care_cases
  set department_reply = reply, department_replied_at = now(), department_replied_by = auth.uid(),
      department_done_at = case when target_done then now() else department_done_at end,
      status = case when target_done then 'IN_PROGRESS' else status end,
      version = version + 1, updated_at = now()
  where id = case_row.id;
  select full_name into customer_name from public.customers where id = case_row.customer_id;
  perform app_private.notify_customer_relationship(organization,
    case when case_row.assigned_user_id is not null then array[case_row.assigned_user_id]
         else array(select app_private.care_desk_users(organization, case_row.branch_id, true)) end,
    'department_reply',
    app_private.care_department_label(case_row.department) || case when target_done then ' has acted' else ' replied' end,
    case_row.case_number || ' · ' || coalesce(customer_name, 'customer') || ': ' || left(reply, 160),
    'customer_care_case', case_row.id, 'reply:' || (case_row.version + 1));
  perform app_private.log_care_event(organization, case_row.id, null,
    case when target_done then 'department_done' else 'department_reply' end, case_row.status,
    case when target_done then 'IN_PROGRESS' else case_row.status end,
    app_private.care_department_label(case_row.department) || ': ' || reply,
    jsonb_build_object('department', case_row.department, 'done', target_done));
  perform app_private.care_audit(organization, case_row.branch_id, 'customer_care_case', case_row.id,
    'department_reply', jsonb_build_object('department', case_row.department, 'done', target_done));
  return app_private.care_case_result(case_row.id);
end;
$$;
revoke all on function public.reply_care_case_department(uuid, bigint, text, boolean) from public, anon;
grant execute on function public.reply_care_case_department(uuid, bigint, text, boolean) to authenticated;

-- ------------------------------------------------------------------ resolve and close
-- A complaint is resolved with its root cause; what was changed so it does not happen again is optional.
drop function if exists public.resolve_care_case(uuid, bigint, text, boolean);
create or replace function public.resolve_care_case(
  target_case_id uuid, expected_version bigint, target_resolution text, target_customer_confirmed boolean,
  target_root_cause text default null, target_corrective_action text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  case_row public.customer_care_cases%rowtype;
  resolution_text text := nullif(btrim(coalesce(target_resolution, '')), '');
  cause text := nullif(btrim(coalesce(target_root_cause, '')), '');
  action_text text := nullif(btrim(coalesce(target_corrective_action, '')), '');
begin
  if resolution_text is null or char_length(resolution_text) not between 5 and 4000 or target_customer_confirmed is null then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_CARE_RESOLUTION';
  end if;
  if (cause is not null and app_private.care_root_cause_label(cause) = cause) or char_length(coalesce(action_text, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_CARE_ROOT_CAUSE';
  end if;
  case_row := app_private.lock_care_case(target_case_id, expected_version, organization, true);
  if case_row.status = 'WITH_DEPARTMENT' then
    raise exception using errcode = '23514', message = 'CUSTOMER_CARE_STILL_WITH_DEPARTMENT';
  end if;
  if case_row.status not in ('NEW', 'IN_PROGRESS') then
    raise exception using errcode = '23514', message = 'CUSTOMER_CARE_CASE_CLOSED';
  end if;
  -- Resolved means the customer said they are satisfied; until then the case stays open.
  if not target_customer_confirmed then
    raise exception using errcode = '23514', message = 'CUSTOMER_CARE_CUSTOMER_NOT_SATISFIED';
  end if;
  if case_row.case_type = 'COMPLAINT' and cause is null then
    raise exception using errcode = '22023', message = 'CARE_ROOT_CAUSE_REQUIRED';
  end if;
  update public.customer_care_cases
  set status = 'RESOLVED', resolution = resolution_text, customer_confirmed = true,
      root_cause = cause, corrective_action = action_text,
      resolved_at = now(), resolved_by = auth.uid(),
      assigned_user_id = coalesce(assigned_user_id, auth.uid()),
      first_contacted_at = coalesce(first_contacted_at, now()),
      next_followup_at = null, followup_note = null,
      version = version + 1, updated_at = now()
  where id = case_row.id;
  update public.complaints set status = 'RESOLVED', resolution = resolution_text, updated_at = now(),
    version = version + 1
  where customer_case_id = case_row.id;
  perform app_private.log_care_event(organization, case_row.id, null, 'resolved', case_row.status, 'RESOLVED',
    resolution_text, jsonb_build_object('customer_confirmed', true, 'root_cause', cause,
      'root_cause_label', app_private.care_root_cause_label(cause), 'corrective_action', action_text));
  perform app_private.care_customer_step(organization, case_row.customer_id, 'CASE_RESOLVED',
    case when case_row.case_type = 'COMPLAINT' then 'Complaint resolved' else 'Customer query resolved' end,
    case_row.case_number || ': ' || left(resolution_text, 300),
    jsonb_build_object('case_id', case_row.id, 'case_number', case_row.case_number));
  perform app_private.care_audit(organization, case_row.branch_id, 'customer_care_case', case_row.id, 'resolved',
    jsonb_build_object('resolution', resolution_text, 'root_cause', cause));
  return app_private.care_case_result(case_row.id);
end;
$$;
revoke all on function public.resolve_care_case(uuid, bigint, text, boolean, text, text) from public, anon;
grant execute on function public.resolve_care_case(uuid, bigint, text, boolean, text, text) to authenticated;

-- A complaint the Manager closes without the customer's confirmation still needs its root cause.
drop function if exists public.close_care_case(uuid, bigint, text);
create or replace function public.close_care_case(
  target_case_id uuid, expected_version bigint, target_reason text,
  target_root_cause text default null, target_corrective_action text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  lead boolean := app_private.is_care_lead(organization);
  case_row public.customer_care_cases%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
  cause text := nullif(btrim(coalesce(target_root_cause, '')), '');
  action_text text := nullif(btrim(coalesce(target_corrective_action, '')), '');
begin
  if char_length(coalesce(reason, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_CARE_ACTION';
  end if;
  if (cause is not null and app_private.care_root_cause_label(cause) = cause) or char_length(coalesce(action_text, '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_CARE_ROOT_CAUSE';
  end if;
  case_row := app_private.lock_care_case(target_case_id, expected_version, organization, true);
  if case_row.status = 'CLOSED' then
    raise exception using errcode = '23514', message = 'CUSTOMER_CARE_CASE_CLOSED';
  end if;
  -- An open case is closed without the customer's confirmation only by the Manager, with a reason.
  if case_row.status <> 'RESOLVED' then
    if not lead then
      raise exception using errcode = '42501', message = 'CUSTOMER_RELATIONSHIP_LEAD_REQUIRED';
    end if;
    if reason is null or char_length(reason) < 5 then
      raise exception using errcode = '22023', message = 'CARE_REASON_REQUIRED';
    end if;
  end if;
  if case_row.case_type = 'COMPLAINT' and coalesce(cause, case_row.root_cause) is null then
    raise exception using errcode = '22023', message = 'CARE_ROOT_CAUSE_REQUIRED';
  end if;
  update public.customer_care_cases
  set status = 'CLOSED', closed_at = now(), closed_by = auth.uid(),
      close_reason = coalesce(reason, 'Customer satisfied'),
      customer_confirmed = case when case_row.status = 'RESOLVED' then customer_confirmed else false end,
      resolved_at = coalesce(resolved_at, now()), resolved_by = coalesce(resolved_by, auth.uid()),
      resolution = coalesce(resolution, reason),
      root_cause = coalesce(cause, root_cause), corrective_action = coalesce(action_text, corrective_action),
      next_followup_at = null, version = version + 1, updated_at = now()
  where id = case_row.id;
  update public.complaints set status = 'RESOLVED', resolution = coalesce(resolution, reason), updated_at = now(),
    version = version + 1
  where customer_case_id = case_row.id and status <> 'RESOLVED';
  perform app_private.log_care_event(organization, case_row.id, null, 'closed', case_row.status, 'CLOSED',
    coalesce(reason, 'Customer satisfied'), jsonb_build_object('without_confirmation', case_row.status <> 'RESOLVED'));
  if case_row.status <> 'RESOLVED' then
    perform app_private.care_customer_step(organization, case_row.customer_id, 'CASE_CLOSED',
      'Customer case closed', case_row.case_number || ': ' || reason,
      jsonb_build_object('case_id', case_row.id, 'case_number', case_row.case_number));
  end if;
  perform app_private.care_audit(organization, case_row.branch_id, 'customer_care_case', case_row.id, 'closed',
    jsonb_build_object('reason', reason, 'from_status', case_row.status, 'root_cause', coalesce(cause, case_row.root_cause)));
  return app_private.care_case_result(case_row.id);
end;
$$;
revoke all on function public.close_care_case(uuid, bigint, text, text, text) from public, anon;
grant execute on function public.close_care_case(uuid, bigint, text, text, text) to authenticated;

-- ------------------------------------------------------------------ settings
-- target_settings: any of the customer_relationship_settings fields. target_questions: a list of
-- {id?, call_type, label, answer_type, unhappy_answer, active, sort_order}; a new one has no id.
create or replace function public.save_customer_relationship_settings(
  expected_version bigint, target_settings jsonb, target_questions jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  settings public.customer_relationship_settings%rowtype;
  item jsonb;
  question_id uuid;
  question_type text;
  answer_type text;
  unhappy text;
  label_text text;
  new_code text;
begin
  if not app_private.is_care_lead(organization) then
    raise exception using errcode = '42501', message = 'CUSTOMER_RELATIONSHIP_LEAD_REQUIRED';
  end if;
  if target_settings is null or jsonb_typeof(target_settings) <> 'object'
     or (target_questions is not null and (jsonb_typeof(target_questions) <> 'array' or jsonb_array_length(target_questions) > 120)) then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_RELATIONSHIP_SETTINGS';
  end if;
  perform app_private.ensure_customer_relationship_defaults(organization);
  select * into settings from public.customer_relationship_settings where organization_id = organization for update;
  if settings.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'CUSTOMER_RELATIONSHIP_SETTINGS_CONFLICT';
  end if;
  begin
    update public.customer_relationship_settings
    set day1_after = coalesce((target_settings->>'day1_after')::integer, day1_after),
        day7_after = coalesce((target_settings->>'day7_after')::integer, day7_after),
        day30_after = coalesce((target_settings->>'day30_after')::integer, day30_after),
        urgent_hours = coalesce((target_settings->>'urgent_hours')::integer, urgent_hours),
        high_hours = coalesce((target_settings->>'high_hours')::integer, high_hours),
        normal_hours = coalesce((target_settings->>'normal_hours')::integer, normal_hours),
        low_hours = coalesce((target_settings->>'low_hours')::integer, low_hours),
        low_score = coalesce((target_settings->>'low_score')::integer, low_score),
        max_attempts = coalesce((target_settings->>'max_attempts')::integer, max_attempts),
        first_service_days = coalesce((target_settings->>'first_service_days')::integer, first_service_days),
        renewal_days_before = coalesce((target_settings->>'renewal_days_before')::integer, renewal_days_before),
        birthday_calls = coalesce((target_settings->>'birthday_calls')::boolean, birthday_calls),
        anniversary_calls = coalesce((target_settings->>'anniversary_calls')::boolean, anniversary_calls),
        delivery_anniversary_calls = coalesce((target_settings->>'delivery_anniversary_calls')::boolean, delivery_anniversary_calls),
        service_calls = coalesce((target_settings->>'service_calls')::boolean, service_calls),
        renewal_calls = coalesce((target_settings->>'renewal_calls')::boolean, renewal_calls),
        version = version + 1, updated_by = auth.uid(), updated_at = now()
    where organization_id = organization;
  exception when check_violation or invalid_text_representation or numeric_value_out_of_range then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_RELATIONSHIP_SETTINGS';
  end;

  for item in select value from jsonb_array_elements(coalesce(target_questions, '[]'::jsonb)) loop
    question_id := nullif(item->>'id', '')::uuid;
    label_text := btrim(coalesce(item->>'label', ''));
    if char_length(label_text) not between 3 and 200 then
      raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_RELATIONSHIP_SETTINGS';
    end if;
    if question_id is not null then
      update public.care_call_questions
      set label = label_text,
          active = coalesce((item->>'active')::boolean, active),
          sort_order = coalesce((item->>'sort_order')::integer, sort_order),
          updated_at = now()
      where id = question_id and organization_id = organization;
      if not found then
        raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_RELATIONSHIP_SETTINGS';
      end if;
    else
      question_type := upper(coalesce(item->>'call_type', ''));
      answer_type := upper(coalesce(item->>'answer_type', 'YES_NO'));
      unhappy := nullif(upper(coalesce(item->>'unhappy_answer', '')), '');
      if question_type not in ('DAY_1', 'DAY_7', 'DAY_30', 'BIRTHDAY', 'WEDDING_ANNIVERSARY', 'DELIVERY_ANNIVERSARY',
                           'FIRST_SERVICE', 'INSURANCE_RENEWAL')
         or answer_type not in ('YES_NO', 'RATING', 'TEXT')
         or (unhappy is not null and (answer_type <> 'YES_NO' or unhappy not in ('YES', 'NO'))) then
        raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_RELATIONSHIP_SETTINGS';
      end if;
      new_code := 'CUSTOM_' || upper(substr(md5(gen_random_uuid()::text), 1, 8));
      insert into public.care_call_questions (organization_id, call_type, code, label, answer_type, unhappy_answer,
        sort_order, active)
      values (organization, question_type, new_code, label_text, answer_type, unhappy,
        coalesce((item->>'sort_order')::integer,
          (select coalesce(max(sort_order), 0) + 1 from public.care_call_questions q
           where q.organization_id = organization and q.call_type = question_type)),
        coalesce((item->>'active')::boolean, true));
    end if;
  end loop;

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'customer_relationship.settings_saved', 'customer_relationship_settings',
    organization::text, jsonb_build_object('settings', target_settings,
      'questions', coalesce(jsonb_array_length(target_questions), 0)));
  return public.get_customer_relationship_settings();
end;
$$;
revoke all on function public.save_customer_relationship_settings(bigint, jsonb, jsonb) from public, anon;
grant execute on function public.save_customer_relationship_settings(bigint, jsonb, jsonb) to authenticated;
