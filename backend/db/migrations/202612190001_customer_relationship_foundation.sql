-- Customer Relationship desk foundation (AGENTS.md §25 Customer Relationship, §54.7 §42-45; owner plan
-- 2026-12-16).
--
-- The dealership's Customer Relationship team looks after the customer once the car is delivered:
--
-- 1. customer_relationship_settings: the days of the calls after delivery (1, 7, 30), the deadline
--    of a complaint by priority, the first free service, which calls through the car's life are on.
-- 2. care_call_questions: the questions asked on each kind of call, each with the answer that means
--    the customer is not satisfied.
-- 3. care_calls: one call to make -- after delivery (day 1 / 7 / 30), birthday, wedding anniversary,
--    delivery anniversary, first free service, insurance renewal -- with its attempts, answers and
--    a 1-10 score. occasion_key makes each call once only.
-- 4. customer_care_events: the timeline of a case or a call.
-- 5. customer_care_cases (complaints and queries) gains the department it is sent to and its reply,
--    the desk owner, the deadline breach and escalation, the customer's confirmation, the close
--    reason and the call or feedback it came from. Statuses:
--      NEW -> IN_PROGRESS -> WITH_DEPARTMENT -> RESOLVED -> CLOSED (reopen goes back to IN_PROGRESS).
-- New tables are read only through the Customer Relationship RPCs (no direct grants).

-- ------------------------------------------------------------------ 1. settings
create table if not exists public.customer_relationship_settings (
  organization_id uuid primary key references public.organizations(id),
  day1_after integer not null default 1 check (day1_after between 0 and 10),
  day7_after integer not null default 7 check (day7_after between 2 and 20),
  day30_after integer not null default 30 check (day30_after between 10 and 90),
  urgent_hours integer not null default 4 check (urgent_hours between 1 and 72),
  high_hours integer not null default 24 check (high_hours between 1 and 168),
  normal_hours integer not null default 48 check (normal_hours between 1 and 336),
  low_hours integer not null default 72 check (low_hours between 1 and 720),
  low_score integer not null default 6 check (low_score between 1 and 9),
  max_attempts integer not null default 3 check (max_attempts between 1 and 10),
  first_service_days integer not null default 30 check (first_service_days between 7 and 365),
  renewal_days_before integer not null default 30 check (renewal_days_before between 7 and 90),
  birthday_calls boolean not null default true,
  anniversary_calls boolean not null default true,
  delivery_anniversary_calls boolean not null default true,
  service_calls boolean not null default true,
  renewal_calls boolean not null default true,
  version bigint not null default 1 check (version > 0),
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now(),
  check (day1_after < day7_after and day7_after < day30_after)
);

-- ------------------------------------------------------------------ 2. questions
create table if not exists public.care_call_questions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  call_type text not null check (call_type in ('DAY_1', 'DAY_7', 'DAY_30', 'BIRTHDAY', 'WEDDING_ANNIVERSARY',
    'DELIVERY_ANNIVERSARY', 'FIRST_SERVICE', 'INSURANCE_RENEWAL')),
  code text not null check (code ~ '^[A-Z_0-9]{2,40}$'),
  label text not null check (char_length(btrim(label)) between 3 and 200),
  -- YES_NO: the unhappy answer is unhappy_answer ('YES' or 'NO'). RATING: 1-5, 2 or less is unhappy.
  -- TEXT: free answer, never unhappy by itself.
  answer_type text not null check (answer_type in ('YES_NO', 'RATING', 'TEXT')),
  unhappy_answer text check (unhappy_answer is null or unhappy_answer in ('YES', 'NO')),
  sort_order integer not null default 0,
  active boolean not null default true,
  updated_at timestamptz not null default now(),
  check (answer_type = 'YES_NO' or unhappy_answer is null)
);
create unique index if not exists care_call_questions_code_idx
  on public.care_call_questions (organization_id, call_type, code);

-- ------------------------------------------------------------------ 3. calls
create table if not exists public.care_calls (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid not null references public.branches(id),
  customer_id uuid not null references public.customers(id),
  booking_id uuid references public.bookings(id),
  delivery_case_id uuid references public.delivery_cases(id),
  insurance_renewal_id uuid references public.insurance_renewals(id),
  call_number text,
  call_type text not null check (call_type in ('DAY_1', 'DAY_7', 'DAY_30', 'BIRTHDAY', 'WEDDING_ANNIVERSARY',
    'DELIVERY_ANNIVERSARY', 'FIRST_SERVICE', 'INSURANCE_RENEWAL')),
  occasion_key text not null check (char_length(occasion_key) between 5 and 160),
  due_on date not null,
  reason text not null check (char_length(reason) between 3 and 300),
  -- DUE: to make. DONE: spoke to the customer. UNREACHABLE: tried max_attempts times.
  -- SKIPPED: not needed (with a reason). CANCELLED: the reason for it went away.
  status text not null default 'DUE' check (status in ('DUE', 'DONE', 'UNREACHABLE', 'SKIPPED', 'CANCELLED')),
  assigned_user_id uuid references public.profiles(id),
  claimed_at timestamptz,
  attempts integer not null default 0 check (attempts between 0 and 50),
  last_attempt_at timestamptz,
  last_outcome text check (last_outcome is null or last_outcome in ('SPOKE', 'NOT_REACHABLE', 'SWITCHED_OFF',
    'WRONG_NUMBER', 'CALL_BACK', 'DECLINED')),
  answers jsonb not null default '{}'::jsonb check (jsonb_typeof(answers) = 'object'),
  score smallint check (score is null or score between 1 and 10),
  unhappy boolean not null default false,
  remarks text check (remarks is null or char_length(remarks) <= 2000),
  skip_reason text check (skip_reason is null or char_length(skip_reason) <= 300),
  feedback_request_id uuid references public.feedback_requests(id),
  feedback_sent_at timestamptz,
  feedback_channel text check (feedback_channel is null or feedback_channel in ('WHATSAPP', 'SMS', 'EMAIL', 'MANUAL')),
  case_id uuid references public.customer_care_cases(id),
  done_at timestamptz,
  done_by uuid references public.profiles(id),
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists care_calls_occasion_idx on public.care_calls (organization_id, occasion_key);
create unique index if not exists care_calls_number_idx
  on public.care_calls (organization_id, call_number) where call_number is not null;
create index if not exists care_calls_queue_idx on public.care_calls (organization_id, branch_id, status, due_on);
create index if not exists care_calls_assignee_idx
  on public.care_calls (organization_id, assigned_user_id, status, due_on) where assigned_user_id is not null;
create index if not exists care_calls_customer_idx on public.care_calls (organization_id, customer_id, due_on desc);
create index if not exists care_calls_delivery_idx on public.care_calls (delivery_case_id) where delivery_case_id is not null;

create or replace function app_private.set_care_call_number()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_number integer;
begin
  if new.call_number is not null then
    return new;
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('care-call-number:' || new.organization_id::text, 0));
  select coalesce(max(substring(call_number from 4)::integer), 0) + 1 into next_number
  from public.care_calls
  where organization_id = new.organization_id and call_number ~ '^FC-[0-9]+$';
  new.call_number := 'FC-' || lpad(next_number::text, 5, '0');
  return new;
end;
$$;
revoke all on function app_private.set_care_call_number() from public, anon, authenticated;
drop trigger if exists care_calls_set_number on public.care_calls;
create trigger care_calls_set_number before insert on public.care_calls
  for each row execute function app_private.set_care_call_number();
drop trigger if exists realtime_care_calls_invalidate on public.care_calls;
create trigger realtime_care_calls_invalidate after insert or update on public.care_calls
  for each row execute function app_private.broadcast_tenant_invalidation('customer-care');

-- ------------------------------------------------------------------ 4. case columns and statuses
alter table public.customer_care_cases
  add column if not exists category text,
  add column if not exists channel text,
  add column if not exists department text,
  add column if not exists department_sent_at timestamptz,
  add column if not exists department_sent_by uuid references public.profiles(id),
  add column if not exists department_note text,
  add column if not exists department_reply text,
  add column if not exists department_replied_at timestamptz,
  add column if not exists department_replied_by uuid references public.profiles(id),
  add column if not exists department_done_at timestamptz,
  add column if not exists claimed_at timestamptz,
  add column if not exists deadline_breached_at timestamptz,
  add column if not exists escalated_at timestamptz,
  add column if not exists escalation_id uuid references public.escalations(id),
  add column if not exists customer_confirmed boolean,
  add column if not exists resolved_by uuid references public.profiles(id),
  add column if not exists close_reason text,
  add column if not exists closed_by uuid references public.profiles(id),
  add column if not exists reopened_count integer not null default 0,
  add column if not exists source_call_id uuid references public.care_calls(id),
  add column if not exists source_feedback_id uuid references public.feedback_requests(id),
  add column if not exists next_followup_at timestamptz,
  add column if not exists followup_note text,
  add column if not exists last_activity_at timestamptz,
  -- Why the complaint happened and what was changed so it does not happen again.
  add column if not exists root_cause text,
  add column if not exists corrective_action text;

do $$
declare
  constraint_name text;
begin
  for constraint_name in
    select conname from pg_constraint
    where conrelid = 'public.customer_care_cases'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) like '%CUSTOMER_CONTACTED%'
  loop
    execute format('alter table public.customer_care_cases drop constraint %I', constraint_name);
  end loop;
end;
$$;

-- Old rows. Contacted / assigned are simply being worked now. The owner of a case is someone on the
-- Customer Relationship desk; a case left with anyone else goes back to the queue.
update public.customer_care_cases
set status = 'IN_PROGRESS'
where status in ('ASSIGNED', 'CUSTOMER_CONTACTED');
update public.customer_care_cases case_row
set assigned_user_id = null
where case_row.assigned_user_id is not null
  and case_row.status in ('NEW', 'IN_PROGRESS')
  and not exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id
    where assignment_row.user_id = case_row.assigned_user_id and assignment_row.active
      and role_row.role_key in ('customer_relationship_manager', 'customer_relationship_executive'));
update public.customer_care_cases case_row
set status = 'NEW'
where case_row.status = 'IN_PROGRESS' and case_row.assigned_user_id is null;
update public.customer_care_cases case_row
set last_activity_at = coalesce(case_row.last_activity_at, case_row.updated_at),
    claimed_at = case when case_row.assigned_user_id is not null then coalesce(case_row.claimed_at, case_row.updated_at) end,
    channel = coalesce(case_row.channel, case when case_row.case_number like 'CC-FB-%' then 'FEEDBACK_FORM' else 'OTHER' end),
    category = coalesce(case_row.category, case case_row.case_type
      when 'COMPLAINT' then 'Service or experience'
      when 'DELIVERY_FOLLOWUP' then 'After-delivery follow-up'
      when 'DOCUMENTATION_QUERY' then 'Documents'
      when 'FEEDBACK' then 'Feedback'
      when 'REVIEW_REQUEST' then 'Review'
      when 'SALES_EXPERIENCE' then 'Sales experience'
      else 'Other' end),
    customer_confirmed = case when case_row.status in ('RESOLVED', 'CLOSED') then coalesce(case_row.customer_confirmed, true) end,
    close_reason = case when case_row.status = 'CLOSED' then coalesce(case_row.close_reason, 'Closed before the Customer Relationship desk') end;
update public.customer_care_cases case_row
set source_feedback_id = complaint_row.source_feedback_id
from public.complaints complaint_row
where complaint_row.customer_case_id = case_row.id and complaint_row.source_feedback_id is not null
  and case_row.source_feedback_id is null;
-- Cases already past their deadline when the desk starts are known backlog: they show as past the
-- deadline, but nobody is notified or escalated for them again (an open escalation stays linked).
update public.customer_care_cases case_row
set deadline_breached_at = now(), escalated_at = now(),
    escalation_id = (select escalation_row.id from public.escalations escalation_row
                     where escalation_row.customer_case_id = case_row.id and escalation_row.status = 'OPEN'
                     order by escalation_row.created_at desc limit 1)
where case_row.status not in ('RESOLVED', 'CLOSED') and case_row.deleted_at is null
  and case_row.sla_due_at < now() and case_row.deadline_breached_at is null;
-- The updates queued the deferred cache trigger; run it now so the table can be altered again.
set constraints all immediate;

alter table public.customer_care_cases add constraint customer_care_cases_status_check check (
  status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT', 'RESOLVED', 'CLOSED'));
alter table public.customer_care_cases drop constraint if exists customer_care_cases_desk_check;
alter table public.customer_care_cases add constraint customer_care_cases_desk_check check (
  (category is null or char_length(btrim(category)) between 2 and 80)
  and (channel is null or channel in ('CALL', 'WALK_IN', 'WHATSAPP', 'EMAIL', 'FEEDBACK_FORM', 'FOLLOWUP_CALL',
       'SOCIAL', 'OTHER'))
  and (department is null or department in ('SALES', 'FINANCE', 'INSURANCE', 'RTO', 'DELIVERY', 'EXCHANGE',
       'INVENTORY', 'ACCESSORIES'))
  and (department_note is null or char_length(department_note) <= 2000)
  and (department_reply is null or char_length(department_reply) <= 4000)
  and (close_reason is null or char_length(close_reason) <= 500)
  and (followup_note is null or char_length(followup_note) <= 500)
  and (root_cause is null or root_cause in ('PROCESS_NOT_FOLLOWED', 'COMMUNICATION_GAP', 'DEPARTMENT_DELAY',
       'VEHICLE_DEFECT', 'DOCUMENTATION_ERROR', 'STAFF_BEHAVIOUR', 'PRICING_BILLING', 'CUSTOMER_EXPECTATION',
       'OTHER'))
  and (corrective_action is null or char_length(corrective_action) <= 2000)
  and reopened_count between 0 and 100
  and (status <> 'WITH_DEPARTMENT' or department is not null)
);
alter table public.customer_care_cases alter column status set default 'NEW';
create index if not exists customer_care_cases_queue_idx
  on public.customer_care_cases (organization_id, branch_id, status, sla_due_at) where deleted_at is null;
create index if not exists customer_care_cases_department_idx
  on public.customer_care_cases (organization_id, department, status) where deleted_at is null and department is not null;
create index if not exists customer_care_cases_customer_idx
  on public.customer_care_cases (organization_id, customer_id, created_at desc) where deleted_at is null;
create index if not exists customer_care_cases_call_idx
  on public.customer_care_cases (source_call_id) where source_call_id is not null;

-- New cases are numbered CR-00001 per dealership (older numbers keep their own form).
create or replace function app_private.set_customer_care_case_number()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_number integer;
begin
  if new.case_number is not null and new.case_number not like 'CC-FB-%' then
    return new;
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('care-case-number:' || new.organization_id::text, 0));
  select coalesce(max(substring(case_number from 4)::integer), 0) + 1 into next_number
  from public.customer_care_cases
  where organization_id = new.organization_id and case_number ~ '^CR-[0-9]+$';
  new.case_number := 'CR-' || lpad(next_number::text, 5, '0');
  new.last_activity_at := coalesce(new.last_activity_at, now());
  return new;
end;
$$;
revoke all on function app_private.set_customer_care_case_number() from public, anon, authenticated;
drop trigger if exists customer_care_cases_set_number on public.customer_care_cases;
create trigger customer_care_cases_set_number before insert on public.customer_care_cases
  for each row execute function app_private.set_customer_care_case_number();

-- Cases the feedback form opened carried a 32-character number; give them readable ones.
update public.customer_care_cases case_row
set case_number = 'CR-' || lpad((numbered.position + coalesce((
      select max(substring(existing.case_number from 4)::integer) from public.customer_care_cases existing
      where existing.organization_id = case_row.organization_id and existing.case_number ~ '^CR-[0-9]+$'), 0))::text, 5, '0')
from (select id, row_number() over (partition by organization_id order by created_at, id) as position
      from public.customer_care_cases where case_number like 'CC-FB-%') numbered
where case_row.id = numbered.id;

-- ------------------------------------------------------------------ 5. timeline
create table if not exists public.customer_care_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  case_id uuid references public.customer_care_cases(id),
  call_id uuid references public.care_calls(id),
  event text not null check (char_length(event) between 2 and 60),
  from_status text,
  to_status text,
  actor_id uuid references public.profiles(id),
  note text check (note is null or char_length(note) <= 2000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  check (case_id is not null or call_id is not null)
);
create index if not exists customer_care_events_case_idx on public.customer_care_events (case_id, created_at) where case_id is not null;
create index if not exists customer_care_events_call_idx on public.customer_care_events (call_id, created_at) where call_id is not null;
create index if not exists customer_care_events_org_idx on public.customer_care_events (organization_id, created_at desc);

-- ------------------------------------------------------------------ access
do $$
declare
  table_name text;
begin
  foreach table_name in array array['customer_relationship_settings', 'care_call_questions', 'care_calls', 'customer_care_events']
  loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('alter table public.%I force row level security', table_name);
    execute format('revoke all on table public.%I from anon, authenticated', table_name);
    execute format('grant all on table public.%I to service_role', table_name);
    execute format('drop policy if exists block_authenticated_hard_delete on public.%I', table_name);
    execute format('create policy block_authenticated_hard_delete on public.%I as restrictive for delete to authenticated using (false)', table_name);
  end loop;
end;
$$;

-- ------------------------------------------------------------------ helpers
-- Customer Relationship Manager-level people assign, close without the customer's confirmation and
-- edit settings.
create or replace function app_private.care_user_is_lead(target_organization_id uuid, target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id
    where assignment_row.user_id = target_user_id and assignment_row.active
      and assignment_row.organization_id = target_organization_id
      and role_row.role_key in ('customer_relationship_manager', 'client_admin', 'system_administrator'));
$$;
revoke all on function app_private.care_user_is_lead(uuid, uuid) from public, anon, authenticated;

create or replace function app_private.is_care_lead(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.care_user_is_lead(target_organization_id, auth.uid());
$$;
revoke all on function app_private.is_care_lead(uuid) from public, anon, authenticated;

create or replace function app_private.care_actor_org(target_permission text)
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
  if organization is null or not app_private.has_permission(organization, target_permission)
     or not app_private.has_permission(organization, 'customer.view') then
    raise exception using errcode = '42501', message = 'CUSTOMER_RELATIONSHIP_PERMISSION_REQUIRED';
  end if;
  return organization;
end;
$$;
revoke all on function app_private.care_actor_org(text) from public, anon, authenticated;

create or replace function app_private.ensure_customer_relationship_defaults(target_organization_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.customer_relationship_settings (organization_id) values (target_organization_id)
  on conflict (organization_id) do nothing;
  insert into public.care_call_questions (organization_id, call_type, code, label, answer_type, unhappy_answer, sort_order)
  select target_organization_id, question.call_type, question.code, question.label, question.answer_type,
    question.unhappy_answer, question.sort_order
  from (values
    ('DAY_1', 'HANDOVER_EXPLAINED', 'Were the car''s features and controls explained to you at delivery?', 'YES_NO', 'NO', 1),
    ('DAY_1', 'DOCUMENTS_RECEIVED', 'Did you receive all the documents (invoice, insurance, RC/TR, warranty book)?', 'YES_NO', 'NO', 2),
    ('DAY_1', 'DELIVERY_ON_TIME', 'Was the car delivered on the promised date and time?', 'YES_NO', 'NO', 3),
    ('DAY_1', 'CAR_CLEAN', 'Was the car clean and free of scratches or damage?', 'YES_NO', 'NO', 4),
    ('DAY_1', 'SALES_EXPERIENCE', 'How was your experience with your Sales Consultant?', 'RATING', null, 5),
    ('DAY_1', 'ANY_ISSUE', 'Is there anything we should look into?', 'TEXT', null, 6),
    ('DAY_7', 'CAR_RUNNING_WELL', 'Is the car running well, with no warning lights or noises?', 'YES_NO', 'NO', 1),
    ('DAY_7', 'ACCESSORIES_FITTED', 'Are all the accessories you paid for fitted and working?', 'YES_NO', 'NO', 2),
    ('DAY_7', 'NUMBER_PLATE', 'Have you received the number plates (HSRP)?', 'YES_NO', 'NO', 3),
    ('DAY_7', 'APP_SETUP', 'Is the connected-car app and the owner''s manual clear to you?', 'YES_NO', 'NO', 4),
    ('DAY_7', 'ANY_ISSUE', 'Is there anything we should look into?', 'TEXT', null, 5),
    ('DAY_30', 'RC_RECEIVED', 'Have you received the RC (registration certificate)?', 'YES_NO', 'NO', 1),
    ('DAY_30', 'LOAN_DOCUMENTS', 'If on a loan: have you received the loan papers and repayment schedule?', 'YES_NO', 'NO', 2),
    ('DAY_30', 'FIRST_SERVICE_INFO', 'Do you know when and where your first free service is due?', 'YES_NO', 'NO', 3),
    ('DAY_30', 'OVERALL', 'Overall, how satisfied are you with the dealership?', 'RATING', null, 4),
    ('DAY_30', 'RECOMMEND', 'Would you recommend us to your friends and family?', 'YES_NO', 'NO', 5),
    ('DAY_30', 'ANY_ISSUE', 'Is there anything we should look into?', 'TEXT', null, 6),
    ('FIRST_SERVICE', 'SERVICE_BOOKED', 'Have you booked your first free service?', 'YES_NO', null, 1),
    ('FIRST_SERVICE', 'ANY_ISSUE', 'Any issue to tell the service team about?', 'TEXT', null, 2),
    ('INSURANCE_RENEWAL', 'RENEW_WITH_US', 'Would you like us to renew your insurance?', 'YES_NO', null, 1),
    ('INSURANCE_RENEWAL', 'CLAIMS_THIS_YEAR', 'Did you make any insurance claim this year?', 'YES_NO', null, 2),
    ('BIRTHDAY', 'WISHED', 'Wished the customer', 'YES_NO', null, 1),
    ('WEDDING_ANNIVERSARY', 'WISHED', 'Wished the customer', 'YES_NO', null, 1),
    ('DELIVERY_ANNIVERSARY', 'WISHED', 'Wished the customer on the car''s anniversary', 'YES_NO', null, 1),
    ('DELIVERY_ANNIVERSARY', 'ANY_ISSUE', 'Is there anything we should look into?', 'TEXT', null, 2)
  ) as question(call_type, code, label, answer_type, unhappy_answer, sort_order)
  on conflict (organization_id, call_type, code) do nothing;
end;
$$;
revoke all on function app_private.ensure_customer_relationship_defaults(uuid) from public, anon, authenticated;

-- The deadline of a new complaint or query, from its priority.
create or replace function app_private.care_deadline(target_organization_id uuid, target_priority text, target_from timestamptz default now())
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select target_from + make_interval(hours => case upper(coalesce(target_priority, 'NORMAL'))
    when 'URGENT' then coalesce(settings.urgent_hours, 4)
    when 'HIGH' then coalesce(settings.high_hours, 24)
    when 'LOW' then coalesce(settings.low_hours, 72)
    else coalesce(settings.normal_hours, 48) end)
  from (select 1) one
  left join public.customer_relationship_settings settings on settings.organization_id = target_organization_id;
$$;
revoke all on function app_private.care_deadline(uuid, text, timestamptz) from public, anon, authenticated;

-- Customer Relationship people (managers and executives) who can work a branch.
create or replace function app_private.care_desk_users(target_organization_id uuid, target_branch_id uuid, leads_only boolean default false)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select distinct profile_row.id
  from public.profiles profile_row
  join public.user_role_assignments assignment_row
    on assignment_row.user_id = profile_row.id and assignment_row.active
   and assignment_row.organization_id = target_organization_id
  join public.roles role_row on role_row.id = assignment_row.role_id
  where profile_row.organization_id = target_organization_id and profile_row.active
    and profile_row.deleted_at is null
    and role_row.role_key = any(case when leads_only then array['customer_relationship_manager']
                                     else array['customer_relationship_manager', 'customer_relationship_executive'] end)
    and (assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
         or assignment_row.scope_branch_id = target_branch_id
         or target_branch_id = any(coalesce(assignment_row.selected_branch_ids, '{}')));
$$;
revoke all on function app_private.care_desk_users(uuid, uuid, boolean) from public, anon, authenticated;

-- The manager of a department, for a branch: who answers a complaint sent to that department.
create or replace function app_private.care_department_role(target_department text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case target_department
    when 'SALES' then 'showroom_manager'
    when 'FINANCE' then 'finance_manager'
    when 'INSURANCE' then 'insurance_manager'
    when 'RTO' then 'rto_manager'
    when 'DELIVERY' then 'delivery_manager'
    when 'EXCHANGE' then 'exchange_manager'
    when 'INVENTORY' then 'inventory_manager'
    when 'ACCESSORIES' then 'inventory_manager'
  end;
$$;

create or replace function app_private.care_department_managers(target_organization_id uuid, target_branch_id uuid, target_department text)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select distinct profile_row.id
  from public.profiles profile_row
  join public.user_role_assignments assignment_row
    on assignment_row.user_id = profile_row.id and assignment_row.active
   and assignment_row.organization_id = target_organization_id
  join public.roles role_row on role_row.id = assignment_row.role_id
  where profile_row.organization_id = target_organization_id and profile_row.active
    and profile_row.deleted_at is null
    and role_row.role_key = app_private.care_department_role(target_department)
    and (assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
         or assignment_row.scope_branch_id = target_branch_id
         or target_branch_id = any(coalesce(assignment_row.selected_branch_ids, '{}')));
$$;
revoke all on function app_private.care_department_managers(uuid, uuid, text) from public, anon, authenticated;

-- Is the signed-in person the manager of the department a case was sent to?
create or replace function app_private.is_care_department_manager(case_row public.customer_care_cases)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case_row.department is not null and exists (
    select 1 from app_private.care_department_managers(case_row.organization_id, case_row.branch_id, case_row.department) person
    where person = auth.uid());
$$;
revoke all on function app_private.is_care_department_manager(public.customer_care_cases) from public, anon, authenticated;

-- One notification per person per event (dedupe), never to the person who acted.
create or replace function app_private.notify_customer_relationship(
  target_organization_id uuid, target_users uuid[], target_event text, target_title text, target_body text,
  target_resource_type text, target_resource_id uuid, target_stage text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type,
    resource_id, dedupe_key)
  select target_organization_id, person.id, 'customer_care.' || target_event, target_title, target_body,
    target_resource_type, target_resource_id,
    'care:' || target_resource_id || ':' || target_stage || ':' || person.id
  from (select distinct unnest(target_users) as id) as person
  join public.profiles profile_row on profile_row.id = person.id
  where person.id is not null and person.id is distinct from auth.uid()
    and profile_row.active and profile_row.deleted_at is null
    and profile_row.organization_id = target_organization_id
  on conflict do nothing;
end;
$$;
revoke all on function app_private.notify_customer_relationship(uuid, uuid[], text, text, text, text, uuid, text) from public, anon, authenticated;

create or replace function app_private.log_care_event(
  target_organization_id uuid, target_case_id uuid, target_call_id uuid, target_event text,
  target_from text, target_to text, target_note text, target_metadata jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.customer_care_events (organization_id, case_id, call_id, event, from_status, to_status,
    actor_id, note, metadata)
  values (target_organization_id, target_case_id, target_call_id, target_event, target_from, target_to,
    auth.uid(), left(target_note, 2000), coalesce(target_metadata, '{}'::jsonb));
  if target_case_id is not null then
    update public.customer_care_cases set last_activity_at = now() where id = target_case_id;
  end if;
end;
$$;
revoke all on function app_private.log_care_event(uuid, uuid, uuid, text, text, text, text, jsonb) from public, anon, authenticated;

-- Labels people read.
create or replace function app_private.care_call_type_label(target_type text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case target_type
    when 'DAY_1' then 'Day 1 thank-you call'
    when 'DAY_7' then 'Day 7 check call'
    when 'DAY_30' then '30-day satisfaction call'
    when 'BIRTHDAY' then 'Birthday'
    when 'WEDDING_ANNIVERSARY' then 'Wedding anniversary'
    when 'DELIVERY_ANNIVERSARY' then 'Car anniversary'
    when 'FIRST_SERVICE' then 'First free service'
    when 'INSURANCE_RENEWAL' then 'Insurance renewal'
    else target_type end;
$$;

create or replace function app_private.care_department_label(target_department text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case target_department
    when 'SALES' then 'Sales' when 'FINANCE' then 'Finance' when 'INSURANCE' then 'Insurance'
    when 'RTO' then 'RTO' when 'DELIVERY' then 'Delivery' when 'EXCHANGE' then 'Exchange'
    when 'INVENTORY' then 'Inventory' when 'ACCESSORIES' then 'Accessories' else target_department end;
$$;

create or replace function app_private.care_root_cause_label(target_root_cause text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case target_root_cause
    when 'PROCESS_NOT_FOLLOWED' then 'Process not followed'
    when 'COMMUNICATION_GAP' then 'Communication gap'
    when 'DEPARTMENT_DELAY' then 'Delay by a department'
    when 'VEHICLE_DEFECT' then 'Vehicle defect'
    when 'DOCUMENTATION_ERROR' then 'Documentation error'
    when 'STAFF_BEHAVIOUR' then 'Staff behaviour'
    when 'PRICING_BILLING' then 'Pricing or billing'
    when 'CUSTOMER_EXPECTATION' then 'Customer expectation'
    when 'OTHER' then 'Other' else target_root_cause end;
$$;

-- The next date a yearly occasion falls on, on or after target_from (29 Feb -> 28 Feb).
create or replace function app_private.care_next_occurrence(target_date date, target_from date)
returns date
language plpgsql
immutable
set search_path = ''
as $$
declare
  year_value integer := extract(year from target_from)::integer;
  candidate date;
begin
  if target_date is null then
    return null;
  end if;
  for offset_years in 0..1 loop
    candidate := make_date(year_value + offset_years, extract(month from target_date)::integer,
      least(extract(day from target_date)::integer,
            extract(day from (make_date(year_value + offset_years, extract(month from target_date)::integer, 1)
                              + interval '1 month - 1 day'))::integer));
    if candidate >= target_from then
      return candidate;
    end if;
  end loop;
  return candidate;
end;
$$;

do $$
declare
  organization uuid;
begin
  for organization in select id from public.organizations loop
    perform app_private.ensure_customer_relationship_defaults(organization);
  end loop;
end;
$$;
