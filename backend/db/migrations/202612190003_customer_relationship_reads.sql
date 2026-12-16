-- Customer Relationship desk, part 3 (owner plan 2026-12-16): what the desk and others read.
--   get_care_call_page              Follow-up Calls (tabs, KPIs, search, filters)
--   get_care_call_detail            one call: customer, car, questions, earlier calls, open cases, timeline
--   get_care_case_page              Customer Cases: complaints and queries
--   get_care_case_detail            one case; also the department manager it was sent to (reply only)
--   get_care_assignees              people a call or case can be given to
--   get_customer_relationship_dashboard
--   get_customer_relationship_feedback_page   feedback and Google reviews after the sale
--   get_customer_relationship_settings
--   get_customer_care_overview      Customer 360: the customer's calls, scores and complaints
--   get_department_care_cases       a department manager: complaints sent to their department
-- Who sees: the Customer Relationship desk of the branch (customer_care.manage); a department
-- manager only the cases sent to their department; Customer 360 anyone who can see the customer.

create or replace function app_private.care_branch_ids(target_organization_id uuid)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(branch_row.id), '{}')
  from public.branches branch_row
  where branch_row.organization_id = target_organization_id and branch_row.deleted_at is null
    and app_private.can_access_branch(target_organization_id, branch_row.id);
$$;
revoke all on function app_private.care_branch_ids(uuid) from public, anon, authenticated;

-- "2026 Hyundai Creta SX · KA01AB1234": the customer's car from the booking.
create or replace function app_private.care_car_label(target_booking_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select nullif(btrim(concat_ws(' · ', app_private.delivery_vehicle_label(booking_row.variant_id),
    (select coalesce(rto_row.registration_number, rto_row.tr_number) from public.rto_cases rto_row
     where rto_row.booking_id = booking_row.id and rto_row.deleted_at is null limit 1))), '')
  from public.bookings booking_row where booking_row.id = target_booking_id;
$$;
revoke all on function app_private.care_car_label(uuid) from public, anon, authenticated;

create or replace function app_private.care_case_stage(case_row public.customer_care_cases)
returns text
language sql
immutable
set search_path = ''
as $$
  select case case_row.status
    when 'NEW' then 'Not taken'
    when 'IN_PROGRESS' then case when case_row.department_done_at is not null and case_row.department_reply is not null
                                 then 'Department replied' else 'Working' end
    when 'WITH_DEPARTMENT' then 'With ' || app_private.care_department_label(case_row.department)
    when 'RESOLVED' then 'Resolved'
    else 'Closed' end;
$$;

-- Why a case needs someone now; null when it does not.
create or replace function app_private.care_case_attention(case_row public.customer_care_cases)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when case_row.status in ('RESOLVED', 'CLOSED') or case_row.deleted_at is not null then null
    when case_row.escalation_id is not null and case_row.sla_due_at < now() then 'Escalated to the Sales Manager'
    when case_row.sla_due_at < now() then 'Past the deadline'
    when case_row.status = 'IN_PROGRESS' and case_row.department_done_at is not null
         and case_row.department_done_at > coalesce(case_row.department_sent_at, case_row.created_at)
      then 'Department replied: call the customer back'
    when case_row.sla_due_at < now() + interval '4 hours' then 'Deadline in under 4 hours'
    when case_row.next_followup_at is not null and case_row.next_followup_at < now() then 'Follow-up overdue'
    when case_row.assigned_user_id is null then 'Not taken yet'
    else null end;
$$;

create or replace function app_private.care_call_attention(call_row public.care_calls, target_today date)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when call_row.status <> 'DUE' then null
    when call_row.due_on < target_today then 'Due ' || to_char(call_row.due_on, 'DD Mon')
    when call_row.due_on = target_today and call_row.last_outcome = 'NOT_REACHABLE' then 'Try again today'
    when call_row.due_on = target_today then 'Due today'
    else null end;
$$;

-- ------------------------------------------------------------------ calls
create or replace function public.get_care_call_page(
  target_view text default 'MINE',
  target_branch_id uuid default null,
  target_assignee uuid default null,
  target_search text default null,
  target_sort text default 'due:asc',
  page_number integer default 1,
  page_size integer default 25,
  target_timezone text default 'Asia/Kolkata'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  scope_branch_ids uuid[];
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  search_digits text;
  today date;
  month_start date;
  result jsonb;
begin
  if target_view not in ('MINE', 'UNASSIGNED', 'TODAY', 'OVERDUE', 'DAY_1', 'DAY_7', 'DAY_30', 'OCCASIONS',
                         'SERVICE', 'RENEWAL', 'DONE', 'ALL')
     or target_sort not in ('due:asc', 'due:desc', 'updated:desc', 'score:asc')
     or page_number < 1 or page_size not in (25, 50, 100)
     or char_length(coalesce(search_value, '')) > 160 then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_RELATIONSHIP_QUERY';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  scope_branch_ids := app_private.care_branch_ids(organization);
  if target_branch_id is not null then
    if not target_branch_id = any(scope_branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    scope_branch_ids := array[target_branch_id];
  end if;
  search_digits := regexp_replace(coalesce(search_value, ''), '\D', '', 'g');
  today := (now() at time zone target_timezone)::date;
  month_start := date_trunc('month', today)::date;

  with scoped as materialized (
    select call_row.id, call_row.status, call_row.version, call_row.call_number, call_row.call_type,
      call_row.due_on, call_row.reason, call_row.branch_id, call_row.customer_id, call_row.booking_id,
      call_row.delivery_case_id, call_row.assigned_user_id, call_row.attempts, call_row.last_attempt_at,
      call_row.last_outcome, call_row.score, call_row.unhappy, call_row.case_id, call_row.feedback_sent_at,
      call_row.done_at, call_row.created_at, call_row.updated_at,
      customer_row.full_name as customer_name, customer_row.primary_phone as customer_phone,
      booking_row.booking_number,
      app_private.care_call_attention(call_row, today) as attention
    from public.care_calls call_row
    join public.customers customer_row on customer_row.id = call_row.customer_id
    left join public.bookings booking_row on booking_row.id = call_row.booking_id
    where call_row.organization_id = organization and call_row.branch_id = any(scope_branch_ids)
  ), filtered as materialized (
    select scoped.* from scoped
    where (target_assignee is null or scoped.assigned_user_id = target_assignee)
      and (search_value is null
           or scoped.call_number ilike '%' || search_value || '%'
           or coalesce(scoped.booking_number, '') ilike '%' || search_value || '%'
           or scoped.customer_name ilike '%' || search_value || '%'
           or (char_length(search_digits) >= 4 and scoped.customer_phone ilike '%' || search_digits || '%'))
  ), viewed as materialized (
    select filtered.* from filtered
    where case target_view
      when 'MINE' then filtered.assigned_user_id = auth.uid() and filtered.status = 'DUE'
      when 'UNASSIGNED' then filtered.assigned_user_id is null and filtered.status = 'DUE'
      when 'TODAY' then filtered.status = 'DUE' and filtered.due_on = today
      when 'OVERDUE' then filtered.status = 'DUE' and filtered.due_on < today
      when 'DAY_1' then filtered.status = 'DUE' and filtered.call_type = 'DAY_1'
      when 'DAY_7' then filtered.status = 'DUE' and filtered.call_type = 'DAY_7'
      when 'DAY_30' then filtered.status = 'DUE' and filtered.call_type = 'DAY_30'
      when 'OCCASIONS' then filtered.status = 'DUE' and filtered.call_type in ('BIRTHDAY', 'WEDDING_ANNIVERSARY', 'DELIVERY_ANNIVERSARY')
      when 'SERVICE' then filtered.status = 'DUE' and filtered.call_type = 'FIRST_SERVICE'
      when 'RENEWAL' then filtered.status = 'DUE' and filtered.call_type = 'INSURANCE_RENEWAL'
      when 'DONE' then filtered.status <> 'DUE'
      else true end
  ), paged as (
    select viewed.* from viewed
    order by
      case when target_sort = 'due:asc' then viewed.due_on end asc,
      case when target_sort = 'due:desc' then viewed.due_on end desc,
      case when target_sort = 'updated:desc' then viewed.updated_at end desc,
      case when target_sort = 'score:asc' then viewed.score end asc nulls last,
      viewed.created_at, viewed.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'today', today,
    'view_counts', jsonb_build_object(
      'MINE', (select count(*) from filtered where assigned_user_id = auth.uid() and status = 'DUE'),
      'UNASSIGNED', (select count(*) from filtered where assigned_user_id is null and status = 'DUE'),
      'TODAY', (select count(*) from filtered where status = 'DUE' and due_on = today),
      'OVERDUE', (select count(*) from filtered where status = 'DUE' and due_on < today),
      'DAY_1', (select count(*) from filtered where status = 'DUE' and call_type = 'DAY_1'),
      'DAY_7', (select count(*) from filtered where status = 'DUE' and call_type = 'DAY_7'),
      'DAY_30', (select count(*) from filtered where status = 'DUE' and call_type = 'DAY_30'),
      'OCCASIONS', (select count(*) from filtered where status = 'DUE' and call_type in ('BIRTHDAY', 'WEDDING_ANNIVERSARY', 'DELIVERY_ANNIVERSARY')),
      'SERVICE', (select count(*) from filtered where status = 'DUE' and call_type = 'FIRST_SERVICE'),
      'RENEWAL', (select count(*) from filtered where status = 'DUE' and call_type = 'INSURANCE_RENEWAL'),
      'DONE', (select count(*) from filtered where status <> 'DUE'),
      'ALL', (select count(*) from filtered)),
    'kpis', jsonb_build_object(
      'due_today', (select count(*) from scoped where status = 'DUE' and due_on = today),
      'overdue', (select count(*) from scoped where status = 'DUE' and due_on < today),
      'not_taken', (select count(*) from scoped where status = 'DUE' and assigned_user_id is null and due_on <= today),
      'done_today', (select count(*) from scoped where status = 'DONE' and (done_at at time zone target_timezone)::date = today),
      'unreachable_month', (select count(*) from scoped where status = 'UNREACHABLE' and updated_at >= month_start),
      'average_score_month', (select round(avg(score), 1) from scoped where status = 'DONE' and score is not null
                                and done_at >= month_start)),
    'is_lead', app_private.is_care_lead(organization),
    'viewer_id', auth.uid(),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name) order by branch_row.name)
                          from public.branches branch_row
                          where branch_row.id = any(app_private.care_branch_ids(organization))), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'status', paged.status, 'version', paged.version, 'call_number', paged.call_number,
        'call_type', paged.call_type, 'call_type_label', app_private.care_call_type_label(paged.call_type),
        'due_on', paged.due_on, 'reason', paged.reason,
        'branch_id', paged.branch_id, 'branch_name', (select name from public.branches where id = paged.branch_id),
        'customer_id', paged.customer_id, 'customer_name', paged.customer_name, 'customer_phone', paged.customer_phone,
        'booking_id', paged.booking_id, 'booking_number', paged.booking_number,
        'car', app_private.care_car_label(paged.booking_id),
        'assigned_user_id', paged.assigned_user_id,
        'assigned_user_name', (select full_name from public.profiles where id = paged.assigned_user_id),
        'attempts', paged.attempts, 'last_attempt_at', paged.last_attempt_at, 'last_outcome', paged.last_outcome,
        'score', paged.score, 'unhappy', paged.unhappy, 'case_id', paged.case_id,
        'case_number', (select case_number from public.customer_care_cases where id = paged.case_id),
        'feedback_sent_at', paged.feedback_sent_at, 'done_at', paged.done_at,
        'attention', paged.attention, 'updated_at', paged.updated_at
      ) order by paged.rn)
      from (select paged.*, row_number() over () as rn from paged) paged
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_care_call_page(text, uuid, uuid, text, text, integer, integer, text) from public, anon;
grant execute on function public.get_care_call_page(text, uuid, uuid, text, text, integer, integer, text) to authenticated;

create or replace function public.get_care_call_detail(target_call_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  call_row public.care_calls%rowtype;
  lead boolean := app_private.is_care_lead(organization);
  today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  select * into call_row from public.care_calls where id = target_call_id and organization_id = organization;
  if not found or not app_private.can_access_branch(organization, call_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'CARE_CALL_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'id', call_row.id, 'status', call_row.status, 'version', call_row.version, 'call_number', call_row.call_number,
    'call_type', call_row.call_type, 'call_type_label', app_private.care_call_type_label(call_row.call_type),
    'due_on', call_row.due_on, 'reason', call_row.reason, 'attention', app_private.care_call_attention(call_row, today),
    'branch_id', call_row.branch_id, 'branch_name', (select name from public.branches where id = call_row.branch_id),
    'assigned_user_id', call_row.assigned_user_id,
    'assigned_user_name', (select full_name from public.profiles where id = call_row.assigned_user_id),
    'attempts', call_row.attempts, 'last_attempt_at', call_row.last_attempt_at, 'last_outcome', call_row.last_outcome,
    'answers', call_row.answers, 'score', call_row.score, 'unhappy', call_row.unhappy, 'remarks', call_row.remarks,
    'skip_reason', call_row.skip_reason, 'done_at', call_row.done_at,
    'done_by_name', (select full_name from public.profiles where id = call_row.done_by),
    'feedback', (select jsonb_build_object('id', feedback_row.id, 'status', feedback_row.status,
                   'channel', feedback_row.channel, 'sent_at', coalesce(call_row.feedback_sent_at, feedback_row.sent_at),
                   'rating', feedback_row.rating, 'comments', feedback_row.comments,
                   'submitted_at', feedback_row.submitted_at, 'sent_to_google_at', feedback_row.review_redirected_at)
                 from public.feedback_requests feedback_row where feedback_row.id = call_row.feedback_request_id),
    'case', (select jsonb_build_object('id', case_row.id, 'case_number', case_row.case_number, 'status', case_row.status,
               'stage', app_private.care_case_stage(case_row))
             from public.customer_care_cases case_row where case_row.id = call_row.case_id),
    'max_attempts', (select max_attempts from public.customer_relationship_settings where organization_id = organization),
    'low_score', (select low_score from public.customer_relationship_settings where organization_id = organization),
    'customer', (select jsonb_build_object('id', customer_row.id, 'name', customer_row.full_name,
                   'phone', customer_row.primary_phone, 'whatsapp_phone', coalesce(customer_row.whatsapp_phone, customer_row.primary_phone),
                   'email', customer_row.primary_email)
                 from public.customers customer_row where customer_row.id = call_row.customer_id),
    'booking', (select jsonb_build_object('id', booking_row.id, 'booking_number', booking_row.booking_number,
                  'car', app_private.care_car_label(booking_row.id),
                  'consultant_name', (select full_name from public.profiles where id = booking_row.assigned_user_id),
                  'delivered_at', (select delivered_at from public.delivery_cases d where d.booking_id = booking_row.id
                                   and d.deleted_at is null order by d.delivered_at desc nulls last limit 1),
                  'delivered_by_name', (select p.full_name from public.delivery_cases d join public.profiles p on p.id = d.delivered_by
                                        where d.booking_id = booking_row.id and d.deleted_at is null limit 1))
                from public.bookings booking_row where booking_row.id = call_row.booking_id),
    'renewal', (select jsonb_build_object('id', renewal_row.id, 'due_date', renewal_row.due_date, 'status', renewal_row.status)
                from public.insurance_renewals renewal_row where renewal_row.id = call_row.insurance_renewal_id),
    'questions', coalesce((select jsonb_agg(jsonb_build_object('code', question.code, 'label', question.label,
                    'answer_type', question.answer_type, 'unhappy_answer', question.unhappy_answer) order by question.sort_order)
                  from public.care_call_questions question
                  where question.organization_id = organization and question.call_type = call_row.call_type
                    and question.active), '[]'::jsonb),
    'other_calls', coalesce((select jsonb_agg(item order by item->>'due_on' desc) from (
                    select jsonb_build_object('id', other.id, 'call_number', other.call_number,
                      'call_type_label', app_private.care_call_type_label(other.call_type), 'due_on', other.due_on,
                      'status', other.status, 'score', other.score, 'unhappy', other.unhappy) as item
                    from public.care_calls other
                    where other.organization_id = organization and other.customer_id = call_row.customer_id
                      and other.id <> call_row.id
                    order by other.due_on desc limit 10) recent), '[]'::jsonb),
    'open_cases', coalesce((select jsonb_agg(jsonb_build_object('id', case_row.id, 'case_number', case_row.case_number,
                    'subject', case_row.subject, 'stage', app_private.care_case_stage(case_row),
                    'sla_due_at', case_row.sla_due_at) order by case_row.created_at desc)
                  from public.customer_care_cases case_row
                  where case_row.organization_id = organization and case_row.customer_id = call_row.customer_id
                    and case_row.deleted_at is null and case_row.status not in ('RESOLVED', 'CLOSED')), '[]'::jsonb),
    'events', coalesce((select jsonb_agg(jsonb_build_object('id', event_row.id, 'event', event_row.event,
                    'from_status', event_row.from_status, 'to_status', event_row.to_status, 'note', event_row.note,
                    'metadata', event_row.metadata, 'created_at', event_row.created_at, 'actor_name', actor_row.full_name)
                    order by event_row.created_at desc, event_row.id)
                  from public.customer_care_events event_row
                  left join public.profiles actor_row on actor_row.id = event_row.actor_id
                  where event_row.call_id = call_row.id and event_row.event <> 'demo_seed'), '[]'::jsonb),
    'permissions', jsonb_build_object(
      'is_lead', lead,
      'can_work', call_row.status = 'DUE' and (lead or coalesce(call_row.assigned_user_id = auth.uid(), false)),
      'can_take', call_row.status = 'DUE' and call_row.assigned_user_id is null,
      'can_reopen', lead and call_row.status in ('UNREACHABLE', 'SKIPPED')));
end;
$$;
revoke all on function public.get_care_call_detail(uuid) from public, anon;
grant execute on function public.get_care_call_detail(uuid) to authenticated;

-- ------------------------------------------------------------------ cases
create or replace function public.get_care_case_page(
  target_view text default 'MINE',
  target_branch_id uuid default null,
  target_assignee uuid default null,
  target_department text default null,
  target_priority text default null,
  target_search text default null,
  target_sort text default 'deadline:asc',
  page_number integer default 1,
  page_size integer default 25,
  target_timezone text default 'Asia/Kolkata'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  scope_branch_ids uuid[];
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  search_digits text;
  open_statuses text[] := array['NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT'];
  week_start timestamptz;
  result jsonb;
begin
  if target_view not in ('MINE', 'UNASSIGNED', 'ATTENTION', 'PAST_DEADLINE', 'WITH_DEPARTMENT', 'OPEN', 'RESOLVED',
                         'CLOSED', 'ALL')
     or target_sort not in ('deadline:asc', 'created:desc', 'updated:desc')
     or (target_department is not null and target_department not in ('SALES', 'FINANCE', 'INSURANCE', 'RTO',
         'DELIVERY', 'EXCHANGE', 'INVENTORY', 'ACCESSORIES'))
     or (target_priority is not null and target_priority not in ('LOW', 'NORMAL', 'HIGH', 'URGENT'))
     or page_number < 1 or page_size not in (25, 50, 100)
     or char_length(coalesce(search_value, '')) > 160 then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_RELATIONSHIP_QUERY';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  scope_branch_ids := app_private.care_branch_ids(organization);
  if target_branch_id is not null then
    if not target_branch_id = any(scope_branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    scope_branch_ids := array[target_branch_id];
  end if;
  search_digits := regexp_replace(coalesce(search_value, ''), '\D', '', 'g');
  week_start := date_trunc('week', now() at time zone target_timezone) at time zone target_timezone;

  with scoped as materialized (
    select case_row.id, case_row.status, case_row.version, case_row.priority, case_row.case_number,
      case_row.case_type, case_row.category, case_row.channel, case_row.subject, case_row.department,
      case_row.department_sent_at, case_row.department_done_at, case_row.branch_id, case_row.customer_id,
      case_row.booking_id, case_row.assigned_user_id, case_row.sla_due_at, case_row.deadline_breached_at,
      case_row.escalated_at, case_row.escalation_id, case_row.resolved_at, case_row.closed_at, case_row.customer_confirmed,
      case_row.next_followup_at, case_row.created_at, case_row.updated_at, case_row.last_activity_at,
      customer_row.full_name as customer_name, customer_row.primary_phone as customer_phone,
      booking_row.booking_number,
      app_private.care_case_stage(case_row) as stage,
      app_private.care_case_attention(case_row) as attention
    from public.customer_care_cases case_row
    join public.customers customer_row on customer_row.id = case_row.customer_id
    left join public.bookings booking_row on booking_row.id = case_row.booking_id
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(scope_branch_ids)
  ), filtered as materialized (
    select scoped.* from scoped
    where (target_assignee is null or scoped.assigned_user_id = target_assignee)
      and (target_department is null or scoped.department = target_department)
      and (target_priority is null or scoped.priority = target_priority)
      and (search_value is null
           or scoped.case_number ilike '%' || search_value || '%'
           or coalesce(scoped.booking_number, '') ilike '%' || search_value || '%'
           or scoped.customer_name ilike '%' || search_value || '%'
           or scoped.subject ilike '%' || search_value || '%'
           or (char_length(search_digits) >= 4 and scoped.customer_phone ilike '%' || search_digits || '%'))
  ), viewed as materialized (
    select filtered.* from filtered
    where case target_view
      when 'MINE' then filtered.assigned_user_id = auth.uid() and filtered.status = any(open_statuses)
      when 'UNASSIGNED' then filtered.assigned_user_id is null and filtered.status = any(open_statuses)
      when 'ATTENTION' then filtered.attention is not null
      when 'PAST_DEADLINE' then filtered.status = any(open_statuses) and filtered.sla_due_at < now()
      when 'WITH_DEPARTMENT' then filtered.status = 'WITH_DEPARTMENT'
      when 'OPEN' then filtered.status = any(open_statuses)
      when 'RESOLVED' then filtered.status = 'RESOLVED'
      when 'CLOSED' then filtered.status = 'CLOSED'
      else true end
  ), paged as (
    select viewed.* from viewed
    order by
      case when target_sort = 'deadline:asc' then (viewed.status = any(open_statuses))::int end desc,
      case when target_sort = 'deadline:asc' then viewed.sla_due_at end asc,
      case when target_sort = 'created:desc' then viewed.created_at end desc,
      case when target_sort = 'updated:desc' then viewed.updated_at end desc,
      viewed.created_at desc, viewed.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'view_counts', jsonb_build_object(
      'MINE', (select count(*) from filtered where assigned_user_id = auth.uid() and status = any(open_statuses)),
      'UNASSIGNED', (select count(*) from filtered where assigned_user_id is null and status = any(open_statuses)),
      'ATTENTION', (select count(*) from filtered where attention is not null),
      'PAST_DEADLINE', (select count(*) from filtered where status = any(open_statuses) and sla_due_at < now()),
      'WITH_DEPARTMENT', (select count(*) from filtered where status = 'WITH_DEPARTMENT'),
      'OPEN', (select count(*) from filtered where status = any(open_statuses)),
      'RESOLVED', (select count(*) from filtered where status = 'RESOLVED'),
      'CLOSED', (select count(*) from filtered where status = 'CLOSED'),
      'ALL', (select count(*) from filtered)),
    'kpis', jsonb_build_object(
      'open', (select count(*) from scoped where status = any(open_statuses)),
      'complaints_open', (select count(*) from scoped where status = any(open_statuses) and case_type = 'COMPLAINT'),
      'past_deadline', (select count(*) from scoped where status = any(open_statuses) and sla_due_at < now()),
      'with_department', (select count(*) from scoped where status = 'WITH_DEPARTMENT'),
      'escalated', (select count(*) from scoped where status = any(open_statuses) and escalation_id is not null),
      'resolved_week', (select count(*) from scoped where resolved_at >= week_start)),
    'is_lead', app_private.is_care_lead(organization),
    'viewer_id', auth.uid(),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name) order by branch_row.name)
                          from public.branches branch_row
                          where branch_row.id = any(app_private.care_branch_ids(organization))), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'status', paged.status, 'version', paged.version, 'priority', paged.priority,
        'case_number', paged.case_number, 'case_type', paged.case_type, 'category', paged.category,
        'channel', paged.channel, 'subject', paged.subject, 'stage', paged.stage,
        'department', paged.department, 'department_sent_at', paged.department_sent_at,
        'department_done_at', paged.department_done_at,
        'branch_id', paged.branch_id, 'branch_name', (select name from public.branches where id = paged.branch_id),
        'customer_id', paged.customer_id, 'customer_name', paged.customer_name, 'customer_phone', paged.customer_phone,
        'booking_id', paged.booking_id, 'booking_number', paged.booking_number,
        'assigned_user_id', paged.assigned_user_id,
        'assigned_user_name', (select full_name from public.profiles where id = paged.assigned_user_id),
        'sla_due_at', paged.sla_due_at, 'escalated_at', case when paged.escalation_id is not null then paged.escalated_at end,
        'resolved_at', paged.resolved_at, 'closed_at', paged.closed_at, 'customer_confirmed', paged.customer_confirmed,
        'next_followup_at', paged.next_followup_at, 'attention', paged.attention,
        'created_at', paged.created_at, 'updated_at', paged.updated_at
      ) order by paged.rn)
      from (select paged.*, row_number() over () as rn from paged) paged
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_care_case_page(text, uuid, uuid, text, text, text, text, integer, integer, text) from public, anon;
grant execute on function public.get_care_case_page(text, uuid, uuid, text, text, text, text, integer, integer, text) to authenticated;

-- One case. The desk sees everything; the manager of the department it was sent to sees the
-- complaint and can only reply.
create or replace function public.get_care_case_detail(target_case_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid;
  case_row public.customer_care_cases%rowtype;
  lead boolean;
  desk boolean;
  department_manager boolean;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  select profile_row.organization_id into organization from public.profiles profile_row
  where profile_row.id = auth.uid() and profile_row.active and profile_row.deleted_at is null;
  select * into case_row from public.customer_care_cases
  where id = target_case_id and organization_id = organization and deleted_at is null;
  if not found then
    raise exception using errcode = 'P0002', message = 'CUSTOMER_CARE_CASE_NOT_FOUND';
  end if;
  lead := app_private.is_care_lead(organization);
  desk := app_private.has_permission(organization, 'customer_care.manage')
          and app_private.has_permission(organization, 'customer.view')
          and app_private.can_access_branch(organization, case_row.branch_id);
  department_manager := app_private.is_care_department_manager(case_row);
  if not desk and not department_manager then
    raise exception using errcode = 'P0002', message = 'CUSTOMER_CARE_CASE_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'id', case_row.id, 'status', case_row.status, 'version', case_row.version, 'priority', case_row.priority,
    'case_number', case_row.case_number, 'case_type', case_row.case_type, 'category', case_row.category,
    'channel', case_row.channel, 'subject', case_row.subject, 'description', case_row.description,
    'stage', app_private.care_case_stage(case_row), 'attention', app_private.care_case_attention(case_row),
    'branch_id', case_row.branch_id, 'branch_name', (select name from public.branches where id = case_row.branch_id),
    'assigned_user_id', case_row.assigned_user_id,
    'assigned_user_name', (select full_name from public.profiles where id = case_row.assigned_user_id),
    'created_by_name', (select full_name from public.profiles where id = case_row.created_by),
    'sla_due_at', case_row.sla_due_at, 'deadline_breached_at', case_row.deadline_breached_at,
    'escalated_at', case when case_row.escalation_id is not null then case_row.escalated_at end,
    'escalation', (select jsonb_build_object('id', escalation_row.id, 'status', escalation_row.status,
                     'severity', escalation_row.severity,
                     'assigned_user_name', (select full_name from public.profiles where id = escalation_row.assigned_user_id))
                   from public.escalations escalation_row where escalation_row.id = case_row.escalation_id),
    'department', jsonb_build_object(
      'code', case_row.department, 'label', app_private.care_department_label(case_row.department),
      'sent_at', case_row.department_sent_at,
      'sent_by_name', (select full_name from public.profiles where id = case_row.department_sent_by),
      'note', case_row.department_note, 'reply', case_row.department_reply,
      'replied_at', case_row.department_replied_at,
      'replied_by_name', (select full_name from public.profiles where id = case_row.department_replied_by),
      'done_at', case_row.department_done_at,
      'managers', coalesce((select jsonb_agg(profile_row.full_name order by profile_row.full_name)
                   from public.profiles profile_row
                   where profile_row.id in (select app_private.care_department_managers(case_row.organization_id,
                     case_row.branch_id, case_row.department))), '[]'::jsonb)),
    'resolution', case_row.resolution, 'customer_confirmed', case_row.customer_confirmed,
    'root_cause', case_row.root_cause, 'root_cause_label', app_private.care_root_cause_label(case_row.root_cause),
    'corrective_action', case_row.corrective_action,
    'resolved_at', case_row.resolved_at,
    'resolved_by_name', (select full_name from public.profiles where id = case_row.resolved_by),
    'closed_at', case_row.closed_at, 'close_reason', case_row.close_reason,
    'closed_by_name', (select full_name from public.profiles where id = case_row.closed_by),
    'reopened_count', case_row.reopened_count,
    'next_followup_at', case_row.next_followup_at, 'followup_note', case_row.followup_note,
    'created_at', case_row.created_at, 'updated_at', case_row.updated_at,
    'customer', (select jsonb_build_object('id', customer_row.id, 'name', customer_row.full_name,
                   'phone', customer_row.primary_phone, 'email', customer_row.primary_email)
                 from public.customers customer_row where customer_row.id = case_row.customer_id),
    'booking', (select jsonb_build_object('id', booking_row.id, 'booking_number', booking_row.booking_number,
                  'status', booking_row.status, 'car', app_private.care_car_label(booking_row.id),
                  'consultant_name', (select full_name from public.profiles where id = booking_row.assigned_user_id))
                from public.bookings booking_row where booking_row.id = case_row.booking_id),
    'source_call', (select jsonb_build_object('id', call_row.id, 'call_number', call_row.call_number,
                      'call_type_label', app_private.care_call_type_label(call_row.call_type),
                      'score', call_row.score, 'answers', call_row.answers, 'remarks', call_row.remarks,
                      'done_at', call_row.done_at,
                      'questions', coalesce((select jsonb_agg(jsonb_build_object('code', q.code, 'label', q.label,
                                     'answer_type', q.answer_type, 'unhappy_answer', q.unhappy_answer) order by q.sort_order)
                                   from public.care_call_questions q
                                   where q.organization_id = call_row.organization_id and q.call_type = call_row.call_type), '[]'::jsonb))
                    from public.care_calls call_row where call_row.id = case_row.source_call_id),
    'source_feedback', (select jsonb_build_object('id', feedback_row.id, 'rating', feedback_row.rating,
                          'comments', feedback_row.comments, 'submitted_at', coalesce(feedback_row.submitted_at, feedback_row.completed_at))
                        from public.feedback_requests feedback_row where feedback_row.id = case_row.source_feedback_id),
    'customer_calls', case when desk then coalesce((select jsonb_agg(item order by item->>'due_on' desc) from (
                        select jsonb_build_object('id', other.id, 'call_number', other.call_number,
                          'call_type_label', app_private.care_call_type_label(other.call_type), 'due_on', other.due_on,
                          'status', other.status, 'score', other.score, 'unhappy', other.unhappy) as item
                        from public.care_calls other
                        where other.organization_id = organization and other.customer_id = case_row.customer_id
                        order by other.due_on desc limit 10) recent), '[]'::jsonb) else '[]'::jsonb end,
    'events', coalesce((select jsonb_agg(jsonb_build_object('id', event_row.id, 'event', event_row.event,
                    'from_status', event_row.from_status, 'to_status', event_row.to_status, 'note', event_row.note,
                    'metadata', event_row.metadata, 'created_at', event_row.created_at, 'actor_name', actor_row.full_name)
                    order by event_row.created_at desc, event_row.id)
                  from public.customer_care_events event_row
                  left join public.profiles actor_row on actor_row.id = event_row.actor_id
                  where event_row.case_id = case_row.id and event_row.event <> 'demo_seed'), '[]'::jsonb),
    'permissions', jsonb_build_object(
      'is_lead', lead and desk,
      'is_desk', desk,
      'is_department_manager', department_manager,
      'can_work', desk and case_row.status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')
                  and (lead or coalesce(case_row.assigned_user_id = auth.uid(), false)),
      'can_take', desk and case_row.assigned_user_id is null and case_row.status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT'),
      'can_reply', department_manager and case_row.status = 'WITH_DEPARTMENT',
      'can_close', desk and ((case_row.status = 'RESOLVED' and (lead or coalesce(case_row.assigned_user_id = auth.uid(), false)))
                             or (lead and case_row.status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT'))),
      'can_reopen', desk and case_row.status in ('RESOLVED', 'CLOSED')
                    and (lead or coalesce(case_row.assigned_user_id = auth.uid(), false))));
end;
$$;
revoke all on function public.get_care_case_detail(uuid) from public, anon;
grant execute on function public.get_care_case_detail(uuid) to authenticated;

-- People a call or case can be given to: active Customer Relationship people covering the branch.
create or replace function public.get_care_assignees(target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  scope_branch_ids uuid[] := app_private.care_branch_ids(organization);
  today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  if target_branch_id is not null and not target_branch_id = any(scope_branch_ids) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', profile_row.id, 'name', profile_row.full_name,
      'role', (select role_row.name from public.user_role_assignments assignment_row
               join public.roles role_row on role_row.id = assignment_row.role_id
               where assignment_row.user_id = profile_row.id and assignment_row.active
                 and role_row.role_key in ('customer_relationship_manager', 'customer_relationship_executive') limit 1),
      'calls_due', (select count(*) from public.care_calls call_row
                    where call_row.organization_id = organization and call_row.assigned_user_id = profile_row.id
                      and call_row.status = 'DUE' and call_row.due_on <= today),
      'open_cases', (select count(*) from public.customer_care_cases case_row
                     where case_row.organization_id = organization and case_row.assigned_user_id = profile_row.id
                       and case_row.deleted_at is null and case_row.status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')))
      order by profile_row.full_name)
    from public.profiles profile_row
    where profile_row.id in (
      select person from public.branches branch_row,
        lateral app_private.care_desk_users(organization, branch_row.id) person
      where branch_row.id = any(case when target_branch_id is null then scope_branch_ids else array[target_branch_id] end))
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_care_assignees(uuid) from public, anon;
grant execute on function public.get_care_assignees(uuid) to authenticated;

-- ------------------------------------------------------------------ dashboard
create or replace function public.get_customer_relationship_dashboard(
  target_branch_id uuid default null,
  target_timezone text default 'Asia/Kolkata'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.manage');
  scope_branch_ids uuid[];
  today date;
  month_start date;
  week_start timestamptz;
  lead boolean := app_private.is_care_lead(organization);
  result jsonb;
begin
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  scope_branch_ids := app_private.care_branch_ids(organization);
  if target_branch_id is not null then
    if not target_branch_id = any(scope_branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    scope_branch_ids := array[target_branch_id];
  end if;
  today := (now() at time zone target_timezone)::date;
  month_start := date_trunc('month', today)::date;
  week_start := date_trunc('week', now() at time zone target_timezone) at time zone target_timezone;

  with calls as materialized (
    select call_row.* from public.care_calls call_row
    where call_row.organization_id = organization and call_row.branch_id = any(scope_branch_ids)
  ), cases as materialized (
    select case_row.* from public.customer_care_cases case_row
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(scope_branch_ids)
  ), feedback as materialized (
    select feedback_row.* from public.feedback_requests feedback_row
    where feedback_row.organization_id = organization and feedback_row.branch_id = any(scope_branch_ids)
      and (feedback_row.booking_id is not null or feedback_row.delivery_case_id is not null)
  ), scored as materialized (
    -- The 1-10 score of each call after delivery, with the branch, consultant and model of the car.
    select call_row.score, call_row.done_at, call_row.branch_id, booking_row.assigned_user_id as consultant_id,
      app_private.delivery_vehicle_label(booking_row.variant_id) as car
    from calls call_row
    left join public.bookings booking_row on booking_row.id = call_row.booking_id
    where call_row.status = 'DONE' and call_row.score is not null
      and call_row.call_type in ('DAY_1', 'DAY_7', 'DAY_30')
  )
  select jsonb_build_object(
    'is_lead', lead,
    'today', today,
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name) order by branch_row.name)
                          from public.branches branch_row
                          where branch_row.id = any(app_private.care_branch_ids(organization))), '[]'::jsonb),
    'kpis', jsonb_build_object(
      'calls_today', (select count(*) from calls where status = 'DUE' and due_on = today),
      'calls_overdue', (select count(*) from calls where status = 'DUE' and due_on < today),
      'my_calls', (select count(*) from calls where status = 'DUE' and due_on <= today and assigned_user_id = auth.uid()),
      'calls_not_taken', (select count(*) from calls where status = 'DUE' and due_on <= today and assigned_user_id is null),
      'complaints_open', (select count(*) from cases where status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT') and case_type = 'COMPLAINT'),
      'cases_open', (select count(*) from cases where status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')),
      'past_deadline', (select count(*) from cases where status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT') and sla_due_at < now()),
      'with_department', (select count(*) from cases where status = 'WITH_DEPARTMENT'),
      'resolved_week', (select count(*) from cases where resolved_at >= week_start),
      'csi_month', (select round(avg(score), 1) from scored where done_at >= month_start),
      'csi_last_month', (select round(avg(score), 1) from scored
                         where done_at >= (month_start - interval '1 month') and done_at < month_start),
      -- NPS: % of 9-10 scores less % of 0-6 scores, from -100 to 100.
      'nps_month', (select round(100.0 * (count(*) filter (where score >= 9) - count(*) filter (where score <= 6))
                         / nullif(count(*), 0)) from scored where done_at >= month_start),
      'nps_last_month', (select round(100.0 * (count(*) filter (where score >= 9) - count(*) filter (where score <= 6))
                         / nullif(count(*), 0)) from scored where done_at >= (month_start - interval '1 month') and done_at < month_start),
      'promoters_month', (select count(*) from scored where done_at >= month_start and score >= 9),
      'passives_month', (select count(*) from scored where done_at >= month_start and score between 7 and 8),
      'detractors_month', (select count(*) from scored where done_at >= month_start and score <= 6),
      'feedback_sent_month', (select count(*) from feedback where coalesce(sent_at, created_at) >= month_start),
      'feedback_received_month', (select count(*) from feedback where status = 'COMPLETED'
                                    and coalesce(submitted_at, completed_at) >= month_start),
      'reviews_sent_month', (select count(*) from feedback where review_redirected_at >= month_start),
      'unreachable_month', (select count(*) from calls where status = 'UNREACHABLE' and updated_at >= month_start)),
    'attention', coalesce((select jsonb_agg(item order by item->>'sort') from (
        select jsonb_build_object('kind', 'case', 'id', case_row.id, 'number', case_row.case_number,
          'customer_name', (select full_name from public.customers where id = case_row.customer_id),
          'title', case_row.subject, 'reason', app_private.care_case_attention(case_row),
          'sort', '1' || to_char(case_row.sla_due_at, 'YYYYMMDDHH24MI')) as item
        from cases case_row
        where case_row.status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')
          and app_private.care_case_attention(case_row) is not null
          and app_private.care_case_attention(case_row) <> 'Not taken yet'
          and (lead or case_row.assigned_user_id = auth.uid() or case_row.assigned_user_id is null)
        order by case_row.sla_due_at limit 8) attention_cases), '[]'::jsonb)
      || coalesce((select jsonb_agg(item order by item->>'sort') from (
        select jsonb_build_object('kind', 'call', 'id', call_row.id, 'number', call_row.call_number,
          'customer_name', (select full_name from public.customers where id = call_row.customer_id),
          'title', app_private.care_call_type_label(call_row.call_type),
          'reason', app_private.care_call_attention(call_row, today),
          'sort', '2' || to_char(call_row.due_on, 'YYYYMMDD')) as item
        from calls call_row
        where call_row.status = 'DUE' and call_row.due_on < today
          and (lead or call_row.assigned_user_id = auth.uid() or call_row.assigned_user_id is null)
        order by call_row.due_on limit 8) attention_calls), '[]'::jsonb),
    'score_trend', coalesce((select jsonb_agg(jsonb_build_object('week', week_row.week_start, 'score', week_row.score,
                      'nps', week_row.nps, 'calls', week_row.calls) order by week_row.week_start)
                    from (select date_trunc('week', done_at at time zone target_timezone)::date as week_start,
                            round(avg(score), 1) as score, count(*) as calls,
                            round(100.0 * (count(*) filter (where score >= 9) - count(*) filter (where score <= 6))
                              / nullif(count(*), 0)) as nps
                          from scored where done_at >= now() - interval '12 weeks'
                          group by 1) week_row), '[]'::jsonb),
    'by_department', coalesce((select jsonb_agg(jsonb_build_object('department', department_row.department,
                      'label', app_private.care_department_label(department_row.department),
                      'open', department_row.open, 'total', department_row.total) order by department_row.total desc)
                    from (select department, count(*) filter (where status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')) as open,
                            count(*) as total
                          from cases where department is not null and created_at >= now() - interval '90 days'
                          group by 1) department_row), '[]'::jsonb),
    'root_causes', coalesce((select jsonb_agg(jsonb_build_object('root_cause', cause_row.root_cause,
                      'label', app_private.care_root_cause_label(cause_row.root_cause), 'total', cause_row.total)
                      order by cause_row.total desc, cause_row.root_cause)
                    from (select root_cause, count(*) as total from cases
                          where root_cause is not null and case_type = 'COMPLAINT'
                            and coalesce(resolved_at, closed_at) >= now() - interval '90 days'
                          group by 1) cause_row), '[]'::jsonb),
    'call_outcomes', jsonb_build_object(
      'spoke', (select count(*) from calls where status = 'DONE' and done_at >= month_start),
      'unhappy', (select count(*) from calls where status = 'DONE' and unhappy and done_at >= month_start),
      'unreachable', (select count(*) from calls where status = 'UNREACHABLE' and updated_at >= month_start),
      'skipped', (select count(*) from calls where status = 'SKIPPED' and updated_at >= month_start)),
    'csi_by_branch', case when lead then coalesce((select jsonb_agg(jsonb_build_object('name', branch_row.name,
                       'score', branch_score.score, 'nps', branch_score.nps, 'calls', branch_score.calls)
                       order by branch_score.score desc nulls last)
                     from (select branch_id, round(avg(score), 1) as score, count(*) as calls,
                             round(100.0 * (count(*) filter (where score >= 9) - count(*) filter (where score <= 6))
                               / nullif(count(*), 0)) as nps
                           from scored where done_at >= now() - interval '90 days' group by 1) branch_score
                     join public.branches branch_row on branch_row.id = branch_score.branch_id), '[]'::jsonb) else '[]'::jsonb end,
    'csi_by_consultant', case when lead then coalesce((select jsonb_agg(jsonb_build_object('name', profile_row.full_name,
                       'score', consultant_score.score, 'nps', consultant_score.nps, 'calls', consultant_score.calls)
                       order by consultant_score.score asc nulls last)
                     from (select consultant_id, round(avg(score), 1) as score, count(*) as calls,
                             round(100.0 * (count(*) filter (where score >= 9) - count(*) filter (where score <= 6))
                               / nullif(count(*), 0)) as nps
                           from scored where done_at >= now() - interval '90 days' and consultant_id is not null
                           group by 1) consultant_score
                     join public.profiles profile_row on profile_row.id = consultant_score.consultant_id
                     limit 10), '[]'::jsonb) else '[]'::jsonb end,
    'team', case when lead then coalesce((select jsonb_agg(jsonb_build_object('id', profile_row.id, 'name', profile_row.full_name,
                       'calls_due', (select count(*) from calls where assigned_user_id = profile_row.id and status = 'DUE' and due_on <= today),
                       'calls_done_month', (select count(*) from calls where done_by = profile_row.id and status = 'DONE' and done_at >= month_start),
                       'open_cases', (select count(*) from cases where assigned_user_id = profile_row.id
                                        and status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')),
                       'past_deadline', (select count(*) from cases where assigned_user_id = profile_row.id
                                        and status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT') and sla_due_at < now()))
                       order by profile_row.full_name)
                     from public.profiles profile_row
                     where profile_row.id in (select person from public.branches branch_row,
                       lateral app_private.care_desk_users(organization, branch_row.id) person
                       where branch_row.id = any(scope_branch_ids))), '[]'::jsonb) else '[]'::jsonb end
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_customer_relationship_dashboard(uuid, text) from public, anon;
grant execute on function public.get_customer_relationship_dashboard(uuid, text) to authenticated;

-- ------------------------------------------------------------------ feedback and reviews
create or replace function public.get_customer_relationship_feedback_page(
  target_view text default 'RECEIVED',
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
  organization uuid := app_private.care_actor_org('customer_care.view');
  scope_branch_ids uuid[];
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  month_start timestamptz := date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
  result jsonb;
begin
  if target_view not in ('RECEIVED', 'AWAITING', 'LOW', 'REVIEWS', 'ALL')
     or page_number < 1 or page_size not in (25, 50, 100) or char_length(coalesce(search_value, '')) > 160 then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_RELATIONSHIP_QUERY';
  end if;
  scope_branch_ids := app_private.care_branch_ids(organization);
  if target_branch_id is not null then
    if not target_branch_id = any(scope_branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    scope_branch_ids := array[target_branch_id];
  end if;
  with scoped as materialized (
    select feedback_row.id, feedback_row.status, feedback_row.channel, feedback_row.rating, feedback_row.comments,
      feedback_row.review_keywords, feedback_row.sent_at, feedback_row.created_at,
      coalesce(feedback_row.submitted_at, feedback_row.completed_at) as submitted_at,
      feedback_row.review_redirected_at, feedback_row.token_expires_at, feedback_row.branch_id,
      feedback_row.customer_id, feedback_row.booking_id, feedback_row.customer_case_id,
      customer_row.full_name as customer_name, customer_row.primary_phone as customer_phone,
      booking_row.booking_number,
      (select case_row.id from public.customer_care_cases case_row
       where case_row.source_feedback_id = feedback_row.id and case_row.deleted_at is null limit 1) as case_id
    from public.feedback_requests feedback_row
    join public.customers customer_row on customer_row.id = feedback_row.customer_id
    left join public.bookings booking_row on booking_row.id = feedback_row.booking_id
    where feedback_row.organization_id = organization and feedback_row.branch_id = any(scope_branch_ids)
      and (feedback_row.booking_id is not null or feedback_row.delivery_case_id is not null)
      and (search_value is null or customer_row.full_name ilike '%' || search_value || '%'
           or coalesce(booking_row.booking_number, '') ilike '%' || search_value || '%'
           or customer_row.primary_phone ilike '%' || regexp_replace(search_value, '\D', '', 'g') || '%')
  ), viewed as materialized (
    select scoped.* from scoped
    where case target_view
      when 'RECEIVED' then scoped.status = 'COMPLETED'
      when 'AWAITING' then scoped.status <> 'COMPLETED'
      when 'LOW' then scoped.status = 'COMPLETED' and scoped.rating <= 3
      when 'REVIEWS' then scoped.status = 'COMPLETED' and scoped.rating >= 4
      else true end
  ), paged as (
    select viewed.* from viewed
    order by coalesce(viewed.submitted_at, viewed.sent_at, viewed.created_at) desc, viewed.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'view_counts', jsonb_build_object(
      'RECEIVED', (select count(*) from scoped where status = 'COMPLETED'),
      'AWAITING', (select count(*) from scoped where status <> 'COMPLETED'),
      'LOW', (select count(*) from scoped where status = 'COMPLETED' and rating <= 3),
      'REVIEWS', (select count(*) from scoped where status = 'COMPLETED' and rating >= 4),
      'ALL', (select count(*) from scoped)),
    'kpis', jsonb_build_object(
      'received_month', (select count(*) from scoped where status = 'COMPLETED' and submitted_at >= month_start),
      'awaiting', (select count(*) from scoped where status <> 'COMPLETED'),
      'average_rating', (select round(avg(rating), 1) from scoped where status = 'COMPLETED' and submitted_at >= now() - interval '90 days'),
      'five_star_month', (select count(*) from scoped where rating = 5 and submitted_at >= month_start),
      'sent_to_google_month', (select count(*) from scoped where review_redirected_at >= month_start),
      'low_month', (select count(*) from scoped where rating <= 3 and submitted_at >= month_start)),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name) order by branch_row.name)
                          from public.branches branch_row
                          where branch_row.id = any(app_private.care_branch_ids(organization))), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'status', paged.status, 'channel', paged.channel, 'rating', paged.rating,
        'comments', paged.comments, 'review_keywords', coalesce(to_jsonb(paged.review_keywords), '[]'::jsonb),
        'sent_at', coalesce(paged.sent_at, paged.created_at), 'submitted_at', paged.submitted_at,
        'sent_to_google_at', paged.review_redirected_at, 'link_expires_at', paged.token_expires_at,
        'branch_name', (select name from public.branches where id = paged.branch_id),
        'customer_id', paged.customer_id, 'customer_name', paged.customer_name, 'customer_phone', paged.customer_phone,
        'booking_id', paged.booking_id, 'booking_number', paged.booking_number,
        'car', app_private.care_car_label(paged.booking_id),
        'case_id', paged.case_id,
        'case_number', (select case_number from public.customer_care_cases where id = paged.case_id),
        'case_stage', (select app_private.care_case_stage(case_row) from public.customer_care_cases case_row where case_row.id = paged.case_id)
      ) order by paged.rn)
      from (select paged.*, row_number() over () as rn from paged) paged
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_customer_relationship_feedback_page(text, uuid, text, integer, integer) from public, anon;
grant execute on function public.get_customer_relationship_feedback_page(text, uuid, text, integer, integer) to authenticated;

-- ------------------------------------------------------------------ settings
create or replace function public.get_customer_relationship_settings()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.view');
begin
  return (select to_jsonb(settings) - 'organization_id' - 'updated_by'
            || jsonb_build_object('updated_by_name', (select full_name from public.profiles where id = settings.updated_by),
                                  'can_edit', app_private.is_care_lead(organization))
          from public.customer_relationship_settings settings where settings.organization_id = organization)
    || jsonb_build_object('questions', coalesce((
         select jsonb_agg(jsonb_build_object('id', question.id, 'call_type', question.call_type, 'code', question.code,
           'label', question.label, 'answer_type', question.answer_type, 'unhappy_answer', question.unhappy_answer,
           'sort_order', question.sort_order, 'active', question.active) order by question.call_type, question.sort_order)
         from public.care_call_questions question where question.organization_id = organization), '[]'::jsonb));
end;
$$;
revoke all on function public.get_customer_relationship_settings() from public, anon;
grant execute on function public.get_customer_relationship_settings() to authenticated;

-- ------------------------------------------------------------------ Customer 360
create or replace function public.get_customer_care_overview(target_customer_id uuid)
returns jsonb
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
  if organization is null or not app_private.has_permission(organization, 'customer.view')
     or not app_private.can_access_customer(organization, target_customer_id) then
    raise exception using errcode = 'P0002', message = 'CUSTOMER_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'can_open', app_private.has_permission(organization, 'customer_care.manage'),
    'average_score', (select round(avg(score), 1) from public.care_calls
                      where organization_id = organization and customer_id = target_customer_id and status = 'DONE'
                        and score is not null),
    'calls', coalesce((select jsonb_agg(item order by item->>'due_on' desc) from (
               select jsonb_build_object('id', call_row.id, 'call_number', call_row.call_number,
                 'call_type_label', app_private.care_call_type_label(call_row.call_type), 'due_on', call_row.due_on,
                 'status', call_row.status, 'score', call_row.score, 'unhappy', call_row.unhappy,
                 'done_at', call_row.done_at,
                 'done_by_name', (select full_name from public.profiles where id = call_row.done_by)) as item
               from public.care_calls call_row
               where call_row.organization_id = organization and call_row.customer_id = target_customer_id
                 and call_row.status <> 'CANCELLED'
               order by call_row.due_on desc limit 12) recent), '[]'::jsonb),
    'cases', coalesce((select jsonb_agg(jsonb_build_object('id', case_row.id, 'case_number', case_row.case_number,
               'subject', case_row.subject, 'category', case_row.category, 'status', case_row.status,
               'stage', app_private.care_case_stage(case_row),
               'department', app_private.care_department_label(case_row.department),
               'created_at', case_row.created_at, 'resolved_at', case_row.resolved_at,
               'resolution', case_row.resolution) order by case_row.created_at desc)
             from public.customer_care_cases case_row
             where case_row.organization_id = organization and case_row.customer_id = target_customer_id
               and case_row.deleted_at is null), '[]'::jsonb));
end;
$$;
revoke all on function public.get_customer_care_overview(uuid) from public, anon;
grant execute on function public.get_customer_care_overview(uuid) to authenticated;

-- ------------------------------------------------------------------ department managers
-- Complaints sent to a department the signed-in person manages, newest first; open ones first.
create or replace function public.get_department_care_cases(target_include_done boolean default false)
returns jsonb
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
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', case_row.id, 'case_number', case_row.case_number,
      'status', case_row.status, 'department', case_row.department,
      'department_label', app_private.care_department_label(case_row.department),
      'subject', case_row.subject, 'priority', case_row.priority,
      'customer_name', (select full_name from public.customers where id = case_row.customer_id),
      'booking_number', (select booking_number from public.bookings where id = case_row.booking_id),
      'sent_at', case_row.department_sent_at, 'sla_due_at', case_row.sla_due_at,
      'replied_at', case_row.department_replied_at, 'done_at', case_row.department_done_at)
      order by (case_row.status = 'WITH_DEPARTMENT') desc, case_row.department_sent_at desc)
    from public.customer_care_cases case_row
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.department is not null and case_row.department_sent_at is not null
      and (case_row.status = 'WITH_DEPARTMENT' or (target_include_done and case_row.department_sent_at > now() - interval '60 days'))
      and app_private.is_care_department_manager(case_row)
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_department_care_cases(boolean) from public, anon;
grant execute on function public.get_department_care_cases(boolean) to authenticated;
