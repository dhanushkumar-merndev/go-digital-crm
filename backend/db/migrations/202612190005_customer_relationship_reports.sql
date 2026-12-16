-- Customer Relationship desk: My Performance, reports, and the places outside the desk that worked
-- customer care cases the old way (owner plan 2026-12-16). Shared functions are patched from their
-- live definition; each anchor must match exactly once, and a patch already applied is skipped.
--
--   * the old case functions refuse (USE_CUSTOMER_RELATIONSHIP_DESK),
--   * Delivery no longer sends the feedback link: Customer Relationship does (customer_care.manage),
--   * the Customer Relationship Executive gets Reports,
--   * the Sales Manager resolving a past-deadline escalation shows on the case's timeline,
--   * reports: CSI, follow-up calls, complaints, feedback and reviews, life-of-car calls, team
--     (Customer Relationship Manager only).

-- ------------------------------------------------------------------ old paths: moved to the desk
do $patch$
declare
  target regprocedure;
  definition text;
  new_text text := $n$begin
  -- Cases are worked on the Customer Relationship desk (owner plan 2026-12-16).
  raise exception using errcode = '42501', message = 'USE_CUSTOMER_RELATIONSHIP_DESK';
$n$;
begin
  foreach target in array array[
    'public.create_customer_care_case(uuid,uuid,uuid,text,text,text,text,uuid,uuid)'::regprocedure,
    'public.update_customer_care_case(uuid,bigint,text,text,text,smallint,text,text,text,text,uuid)'::regprocedure]
  loop
    definition := pg_get_functiondef(target);
    continue when position('USE_CUSTOMER_RELATIONSHIP_DESK' in definition) > 0;
    if array_length(string_to_array(definition, E'\nbegin\n'), 1) <> 2 then
      raise exception '% begin anchor not found once', target;
    end if;
    execute replace(definition, E'\nbegin\n', E'\n' || new_text);
  end loop;
end;
$patch$;

-- ------------------------------------------------------------------ feedback link: Customer Relationship
do $patch$
declare
  definition text := pg_get_functiondef('public.request_delivery_feedback(uuid,text,uuid)'::regprocedure);
  old_text text := $o$    or not app_private.has_permission(current_organization_id, 'delivery.manage')$o$;
  new_text text := $n$    or not app_private.has_permission(current_organization_id, 'customer_care.manage')$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'request_delivery_feedback anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.trigger_delivery_feedback_request(uuid,text)'::regprocedure);
  old_text text := $o$not app_private.has_permission(org,'delivery.manage')$o$;
  new_text text := $n$not app_private.has_permission(org,'customer_care.manage')$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'trigger_delivery_feedback_request anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ Executive gets Reports
do $patch$
declare
  definition text := pg_get_functiondef('app_private.operations_executive_permissions(text)'::regprocedure);
  old_text text := $o$'customer_care.view', 'customer_care.manage', 'customer_care.escalate',$o$;
  new_text text := $n$'customer_care.view', 'customer_care.manage', 'customer_care.escalate', 'report.view', 'report.export',$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'operations_executive_permissions customer care anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.role_permissions (role_id, permission_id)
select role_row.id, permission_row.id
from public.roles role_row
cross join public.permissions permission_row
where role_row.role_key = 'customer_relationship_executive' and role_row.system_role
  and permission_row.permission_key in ('report.view', 'report.export')
on conflict do nothing;
select set_config('request.jwt.claims', '', true);

-- ------------------------------------------------------------------ Sales Manager answers an escalation
-- The case stays open: the desk still calls the customer and closes it. The answer goes on the
-- case's timeline and to whoever owns it.
create or replace function app_private.note_care_escalation_resolved()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.customer_care_cases%rowtype;
  resolver text;
begin
  if new.resource_type <> 'customer_care_case' or new.customer_case_id is null
     or old.status = new.status or new.status <> 'RESOLVED' then
    return new;
  end if;
  select * into case_row from public.customer_care_cases where id = new.customer_case_id;
  if not found then
    return new;
  end if;
  select full_name into resolver from public.profiles where id = auth.uid();
  perform app_private.log_care_event(case_row.organization_id, case_row.id, null, 'escalation_answered',
    case_row.status, case_row.status, coalesce(resolver, 'Sales Manager') || ' answered the escalation',
    jsonb_build_object('escalation_id', new.id));
  if case_row.status not in ('RESOLVED', 'CLOSED') then
    perform app_private.notify_customer_relationship(case_row.organization_id,
      case when case_row.assigned_user_id is not null then array[case_row.assigned_user_id]
           else array(select app_private.care_desk_users(case_row.organization_id, case_row.branch_id, true)) end,
      'escalation_answered', 'Sales Manager answered the escalation',
      case_row.case_number || ': call the customer back and close the case', 'customer_care_case', case_row.id,
      'escalation:' || new.id);
  end if;
  return new;
end;
$$;
revoke all on function app_private.note_care_escalation_resolved() from public, anon, authenticated;

drop trigger if exists escalations_care_answered on public.escalations;
create trigger escalations_care_answered
after update of status on public.escalations
for each row execute function app_private.note_care_escalation_resolved();

-- ------------------------------------------------------------------ My Performance
create or replace function public.get_customer_relationship_performance(
  target_from_date date default null,
  target_to_date date default null,
  target_user_id uuid default null,
  target_timezone text default 'Asia/Kolkata'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.care_actor_org('customer_care.view');
  lead boolean := app_private.is_care_lead(organization);
  person uuid := coalesce(target_user_id, auth.uid());
  scope_branch_ids uuid[] := app_private.care_branch_ids(organization);
  from_date date;
  to_date date;
  period_start timestamptz;
  period_end timestamptz;
  result jsonb;
begin
  if person <> auth.uid() and not lead then
    raise exception using errcode = '42501', message = 'CUSTOMER_RELATIONSHIP_LEAD_REQUIRED';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  from_date := coalesce(target_from_date, date_trunc('month', now() at time zone target_timezone)::date);
  to_date := coalesce(target_to_date, (now() at time zone target_timezone)::date);
  if from_date > to_date or to_date - from_date > 400 then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_RELATIONSHIP_PERIOD';
  end if;
  period_start := from_date::timestamp at time zone target_timezone;
  period_end := (to_date + 1)::timestamp at time zone target_timezone;

  with events as materialized (
    select event_row.*, (event_row.created_at at time zone target_timezone)::date as day
    from public.customer_care_events event_row
    where event_row.organization_id = organization
      and event_row.created_at >= period_start and event_row.created_at < period_end
      and (event_row.case_id is null or exists (select 1 from public.customer_care_cases c
             where c.id = event_row.case_id and c.branch_id = any(scope_branch_ids)))
      and (event_row.call_id is null or exists (select 1 from public.care_calls c
             where c.id = event_row.call_id and c.branch_id = any(scope_branch_ids)))
  ), mine as materialized (
    select * from events where actor_id = person
  ), my_calls as materialized (
    select call_row.* from public.care_calls call_row
    where call_row.organization_id = organization and call_row.branch_id = any(scope_branch_ids)
      and call_row.done_by = person and call_row.done_at >= period_start and call_row.done_at < period_end
  ), my_resolved as materialized (
    select case_row.* from public.customer_care_cases case_row
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(scope_branch_ids) and case_row.resolved_by = person
      and case_row.resolved_at >= period_start and case_row.resolved_at < period_end
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', from_date, 'to', to_date),
    'person', jsonb_build_object('id', person, 'name', (select full_name from public.profiles where id = person)),
    'is_lead', lead,
    'kpis', jsonb_build_object(
      'calls_made', (select count(*) from mine where event in ('attempt', 'unreachable', 'done')),
      'calls_done', (select count(*) from my_calls where status = 'DONE'),
      'reach_rate', (select case when count(*) = 0 then null
                                 else round(100.0 * count(*) filter (where status = 'DONE') / count(*), 1) end
                     from my_calls where status in ('DONE', 'UNREACHABLE')),
      'average_score', (select round(avg(score)::numeric, 1) from my_calls where score is not null),
      'nps', (select round(100.0 * (count(*) filter (where score >= 9) - count(*) filter (where score <= 6))
                / nullif(count(*), 0)) from my_calls
              where score is not null and call_type in ('DAY_1', 'DAY_7', 'DAY_30')),
      'unhappy', (select count(*) from my_calls where unhappy),
      'feedback_sent', (select count(*) from mine where event = 'feedback_sent'),
      'cases_open_now', (select count(*) from public.customer_care_cases c where c.organization_id = organization
                         and c.deleted_at is null and c.branch_id = any(scope_branch_ids) and c.assigned_user_id = person
                         and c.status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')),
      'cases_resolved', (select count(*) from my_resolved),
      'resolved_on_time', (select case when count(*) = 0 then null
                                       else round(100.0 * count(*) filter (where resolved_at <= sla_due_at) / count(*), 1) end
                           from my_resolved),
      'average_hours_to_resolve', (select round(avg(extract(epoch from resolved_at - created_at) / 3600)::numeric, 1)
                                   from my_resolved),
      'sent_to_department', (select count(*) from mine where event = 'sent_to_department')),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', days.day::date,
        'calls', (select count(*) from mine where day = days.day::date and event in ('attempt', 'unreachable', 'done')),
        'done', (select count(*) from mine where day = days.day::date and event = 'done'),
        'resolved', (select count(*) from mine where day = days.day::date and event = 'resolved')) order by days.day)
      from generate_series(from_date, to_date, interval '1 day') as days(day)), '[]'::jsonb),
    'people', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('user_id', people.id, 'name', people.full_name,
        'calls_made', (select count(*) from events where actor_id = people.id and event in ('attempt', 'unreachable', 'done')),
        'calls_done', (select count(*) from events where actor_id = people.id and event = 'done'),
        'average_score', (select round(avg(c.score)::numeric, 1) from public.care_calls c
                          where c.organization_id = organization and c.done_by = people.id and c.score is not null
                            and c.done_at >= period_start and c.done_at < period_end),
        'nps', (select round(100.0 * (count(*) filter (where c.score >= 9) - count(*) filter (where c.score <= 6))
                  / nullif(count(*), 0)) from public.care_calls c
                where c.organization_id = organization and c.done_by = people.id and c.score is not null
                  and c.call_type in ('DAY_1', 'DAY_7', 'DAY_30')
                  and c.done_at >= period_start and c.done_at < period_end),
        'open_now', (select count(*) from public.customer_care_cases c where c.organization_id = organization
                     and c.deleted_at is null and c.branch_id = any(scope_branch_ids) and c.assigned_user_id = people.id
                     and c.status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')),
        'calls_due', (select count(*) from public.care_calls c where c.organization_id = organization
                      and c.branch_id = any(scope_branch_ids) and c.assigned_user_id = people.id and c.status = 'DUE'),
        'resolved', (select count(*) from events where actor_id = people.id and event = 'resolved'))
        order by people.full_name)
      from public.profiles people
      where people.id in (select p from unnest(scope_branch_ids) b, lateral app_private.care_desk_users(organization, b) p)
    ), '[]'::jsonb) end
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_customer_relationship_performance(date, date, uuid, text) from public, anon;
grant execute on function public.get_customer_relationship_performance(date, date, uuid, text) to authenticated;

-- ------------------------------------------------------------------ reports
--   CARE_CSI            CSI by showroom, Sales Consultant and model: calls, average score, not satisfied
--   CARE_CALLS          after-delivery calls in the period: outcome, attempts, score, answers
--   CARE_COMPLAINTS     cases opened in the period: department, deadline, time to resolve
--   CARE_FEEDBACK       feedback forms sent and filled, ratings, Google reviews opened
--   CARE_LIFE_CALLS     birthday, anniversary, service and renewal calls
--   CARE_TEAM           each person's calls and cases (Customer Relationship Manager only)
do $patch$
declare
  definition text;
begin
  select pg_get_constraintdef(oid) into definition from pg_constraint
  where conrelid = 'public.report_exports'::regclass and conname = 'report_exports_report_key_check';
  if position('CARE_CSI' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, $o$'EXCHANGE_APPROVALS'::text$o$), 1) <> 2 then
    raise exception 'report_exports_report_key_check anchor not found once';
  end if;
  definition := replace(definition, $o$'EXCHANGE_APPROVALS'::text$o$,
    $n$'EXCHANGE_APPROVALS'::text, 'CARE_CSI'::text, 'CARE_CALLS'::text, 'CARE_COMPLAINTS'::text, 'CARE_FEEDBACK'::text, 'CARE_LIFE_CALLS'::text, 'CARE_TEAM'::text$n$);
  alter table public.report_exports drop constraint report_exports_report_key_check;
  execute 'alter table public.report_exports add constraint report_exports_report_key_check ' || definition;
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.admin_report_permission(text)'::regprocedure);
  old_text text := $o$    when 'EXCHANGE_APPROVALS' then array['exchange.manage']$o$;
  new_text text := $n$    when 'EXCHANGE_APPROVALS' then array['exchange.manage']
    when 'CARE_CSI' then array['customer_care.view']
    when 'CARE_CALLS' then array['customer_care.view']
    when 'CARE_COMPLAINTS' then array['customer_care.view']
    when 'CARE_FEEDBACK' then array['customer_care.view']
    when 'CARE_LIFE_CALLS' then array['customer_care.view']
    when 'CARE_TEAM' then array['customer_care.manage']$n$;
begin
  if position('CARE_CSI' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'admin_report_permission anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.request_report_export(text,uuid,uuid,text,date,date)'::regprocedure);
  edits text[][] := array[
    array[$o$      'EXCHANGE_APPROVALS') then$o$,
          $n$      'EXCHANGE_APPROVALS',
      'CARE_CSI', 'CARE_CALLS', 'CARE_COMPLAINTS', 'CARE_FEEDBACK', 'CARE_LIFE_CALLS', 'CARE_TEAM') then$n$],
    array[$o$ and normalized_key not like 'EXCHANGE\_%' then$o$,
          $n$ and normalized_key not like 'EXCHANGE\_%' and normalized_key not like 'CARE\_%' then$n$],
    array[$o$  if normalized_key = 'EXCHANGE_APPROVALS' and not app_private.is_exchange_lead(current_organization_id) then$o$,
          $n$  if normalized_key = 'CARE_TEAM' and not app_private.is_care_lead(current_organization_id) then
    raise exception using errcode = '42501', message = 'REPORT_EXPORT_PERMISSION_REQUIRED';
  end if;
  if normalized_key = 'EXCHANGE_APPROVALS' and not app_private.is_exchange_lead(current_organization_id) then$n$]];
  edit text[];
begin
  if position('CARE_TEAM' in definition) > 0 then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if array_length(string_to_array(definition, edit[1]), 1) <> 2 then
      raise exception 'request_report_export anchor not found once: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  execute definition;
end;
$patch$;

create or replace function app_private.customer_relationship_report_rows(export_row public.report_exports)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := export_row.organization_id;
  scope_branch_ids uuid[] := app_private.report_branch_ids(export_row.organization_id, export_row.requested_by, export_row.branch_id);
  from_date date := coalesce(export_row.period_from, date_trunc('month', now() at time zone 'Asia/Kolkata')::date);
  to_date date := coalesce(export_row.period_to, (now() at time zone 'Asia/Kolkata')::date);
  period_start timestamptz := from_date::timestamp at time zone 'Asia/Kolkata';
  period_end timestamptz := (to_date + 1)::timestamp at time zone 'Asia/Kolkata';
  result jsonb;
begin
  case export_row.report_key
  when 'CARE_CSI' then
    select coalesce(jsonb_agg(item order by item ->> 'branch', item ->> 'sales_consultant', item ->> 'model'), '[]'::jsonb)
    into result from (
      select jsonb_build_object('branch', branch_row.name,
        'sales_consultant', coalesce(consultant.full_name, 'Not set'),
        'model', coalesce(app_private.care_car_label(call_row.booking_id), ''),
        'calls_done', count(*), 'average_score', round(avg(call_row.score)::numeric, 1),
        'csi_percent', round(avg(call_row.score)::numeric * 10, 1),
        'promoters_9_10', count(*) filter (where call_row.score >= 9),
        'passives_7_8', count(*) filter (where call_row.score between 7 and 8),
        'detractors_0_6', count(*) filter (where call_row.score <= 6),
        'nps', round(100.0 * (count(*) filter (where call_row.score >= 9) - count(*) filter (where call_row.score <= 6))
                 / count(*)),
        'not_satisfied', count(*) filter (where call_row.unhappy),
        'complaints', count(call_row.case_id)) as item
      from public.care_calls call_row
      join public.branches branch_row on branch_row.id = call_row.branch_id
      left join public.bookings booking_row on booking_row.id = call_row.booking_id
      left join public.profiles consultant on consultant.id = booking_row.assigned_user_id
      where call_row.organization_id = organization and call_row.branch_id = any(scope_branch_ids)
        and call_row.call_type in ('DAY_1', 'DAY_7', 'DAY_30') and call_row.status = 'DONE' and call_row.score is not null
        and call_row.done_at >= period_start and call_row.done_at < period_end
      group by branch_row.name, consultant.full_name, app_private.care_car_label(call_row.booking_id)
      limit 10000) rows;
  when 'CARE_CALLS' then
    select coalesce(jsonb_agg(item order by item ->> 'due_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('call', call_row.call_number, 'branch', branch_row.name,
        'type', app_private.care_call_type_label(call_row.call_type), 'due_on', call_row.due_on,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'car', app_private.care_car_label(call_row.booking_id),
        'status', case call_row.status when 'DUE' then 'Due' when 'DONE' then 'Done' when 'UNREACHABLE' then 'Could not reach'
                                       when 'SKIPPED' then 'Skipped' else 'Cancelled' end,
        'attempts', call_row.attempts,
        'last_outcome', initcap(replace(lower(coalesce(call_row.last_outcome, '')), '_', ' ')),
        'score', call_row.score, 'not_satisfied', case when call_row.unhappy then 'Yes' else '' end,
        'complaint', (select case_number from public.customer_care_cases where id = call_row.case_id),
        'feedback_sent', case when call_row.feedback_sent_at is not null then 'Yes' else '' end,
        'remarks', coalesce(call_row.remarks, call_row.skip_reason),
        'handled_by', (select full_name from public.profiles where id = coalesce(call_row.done_by, call_row.assigned_user_id)),
        'done_on', (call_row.done_at at time zone 'Asia/Kolkata')::date) as item
      from public.care_calls call_row
      join public.customers customer_row on customer_row.id = call_row.customer_id
      join public.branches branch_row on branch_row.id = call_row.branch_id
      where call_row.organization_id = organization and call_row.branch_id = any(scope_branch_ids)
        and call_row.call_type in ('DAY_1', 'DAY_7', 'DAY_30') and call_row.status <> 'CANCELLED'
        and call_row.due_on between from_date and to_date
      limit 10000) rows;
  when 'CARE_COMPLAINTS' then
    select coalesce(jsonb_agg(item order by item ->> 'opened_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', case_row.case_number, 'branch', branch_row.name,
        'opened_on', (case_row.created_at at time zone 'Asia/Kolkata')::date,
        'type', initcap(replace(lower(case_row.case_type), '_', ' ')), 'category', case_row.category,
        'channel', initcap(replace(lower(coalesce(case_row.channel, '')), '_', ' ')),
        'priority', initcap(lower(case_row.priority)),
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone, 'subject', case_row.subject,
        'department', coalesce(app_private.care_department_label(case_row.department), ''),
        'department_replied', case when case_row.department_replied_at is not null then 'Yes' else '' end,
        'stage', app_private.care_case_stage(case_row),
        'deadline', to_char(case_row.sla_due_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI'),
        'past_deadline', case when case_row.deadline_breached_at is not null
                                or coalesce(case_row.resolved_at, now()) > case_row.sla_due_at then 'Yes' else '' end,
        'escalated_to_sales_manager', case when case_row.escalation_id is not null then 'Yes' else '' end,
        'hours_to_resolve', round((extract(epoch from case_row.resolved_at - case_row.created_at) / 3600)::numeric, 1),
        'customer_confirmed', case case_row.customer_confirmed when true then 'Yes' when false then 'No' else '' end,
        'handled_by', (select full_name from public.profiles where id = case_row.assigned_user_id),
        'resolution', coalesce(case_row.resolution, case_row.close_reason),
        'root_cause', coalesce(app_private.care_root_cause_label(case_row.root_cause), ''),
        'corrective_action', coalesce(case_row.corrective_action, '')) as item
      from public.customer_care_cases case_row
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids)
        and case_row.case_type in ('COMPLAINT', 'DOCUMENTATION_QUERY', 'SALES_EXPERIENCE', 'OTHER')
        and case_row.created_at >= period_start and case_row.created_at < period_end
      limit 10000) rows;
  when 'CARE_FEEDBACK' then
    select coalesce(jsonb_agg(item order by item ->> 'sent_on' desc nulls last), '[]'::jsonb) into result from (
      select jsonb_build_object('branch', branch_row.name,
        'sent_on', (feedback_row.sent_at at time zone 'Asia/Kolkata')::date,
        'channel', initcap(lower(coalesce(feedback_row.channel, ''))),
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'car', app_private.care_car_label(feedback_row.booking_id),
        'filled_on', (coalesce(feedback_row.submitted_at, feedback_row.completed_at) at time zone 'Asia/Kolkata')::date,
        'rating', feedback_row.rating, 'comments', feedback_row.comments,
        'google_review_opened', case when feedback_row.review_redirected_at is not null then 'Yes' else '' end,
        'complaint', (select case_number from public.customer_care_cases where id = feedback_row.customer_case_id),
        'sent_by', (select full_name from public.profiles where id = feedback_row.requested_by)) as item
      from public.feedback_requests feedback_row
      join public.branches branch_row on branch_row.id = feedback_row.branch_id
      left join public.customers customer_row on customer_row.id = feedback_row.customer_id
      where feedback_row.organization_id = organization and feedback_row.branch_id = any(scope_branch_ids)
        and feedback_row.booking_id is not null
        and coalesce(feedback_row.sent_at, feedback_row.created_at) >= period_start
        and coalesce(feedback_row.sent_at, feedback_row.created_at) < period_end
      limit 10000) rows;
  when 'CARE_LIFE_CALLS' then
    select coalesce(jsonb_agg(item order by item ->> 'due_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('call', call_row.call_number, 'branch', branch_row.name,
        'type', app_private.care_call_type_label(call_row.call_type), 'why', call_row.reason, 'due_on', call_row.due_on,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'car', app_private.care_car_label(call_row.booking_id),
        'status', case call_row.status when 'DUE' then 'Due' when 'DONE' then 'Done' when 'UNREACHABLE' then 'Could not reach'
                                       when 'SKIPPED' then 'Skipped' else 'Cancelled' end,
        'attempts', call_row.attempts, 'remarks', coalesce(call_row.remarks, call_row.skip_reason),
        'handled_by', (select full_name from public.profiles where id = coalesce(call_row.done_by, call_row.assigned_user_id)),
        'done_on', (call_row.done_at at time zone 'Asia/Kolkata')::date) as item
      from public.care_calls call_row
      join public.customers customer_row on customer_row.id = call_row.customer_id
      join public.branches branch_row on branch_row.id = call_row.branch_id
      where call_row.organization_id = organization and call_row.branch_id = any(scope_branch_ids)
        and call_row.call_type not in ('DAY_1', 'DAY_7', 'DAY_30')
        and call_row.due_on between from_date and to_date
      limit 10000) rows;
  when 'CARE_TEAM' then
    select coalesce(jsonb_agg(item order by item ->> 'person'), '[]'::jsonb) into result from (
      select jsonb_build_object('person', people.full_name,
        'calls_made', (select count(*) from public.customer_care_events e where e.organization_id = organization
                       and e.actor_id = people.id and e.event in ('attempt', 'unreachable', 'done')
                       and e.created_at >= period_start and e.created_at < period_end),
        'calls_done', (select count(*) from public.care_calls c where c.organization_id = organization
                       and c.done_by = people.id and c.status = 'DONE' and c.done_at >= period_start and c.done_at < period_end),
        'average_score', (select round(avg(c.score)::numeric, 1) from public.care_calls c where c.organization_id = organization
                          and c.done_by = people.id and c.score is not null and c.done_at >= period_start and c.done_at < period_end),
        'could_not_reach', (select count(*) from public.care_calls c where c.organization_id = organization
                            and c.done_by = people.id and c.status = 'UNREACHABLE' and c.done_at >= period_start and c.done_at < period_end),
        'calls_due_now', (select count(*) from public.care_calls c where c.organization_id = organization
                          and c.assigned_user_id = people.id and c.status = 'DUE'),
        'cases_open_now', (select count(*) from public.customer_care_cases c where c.organization_id = organization
                           and c.deleted_at is null and c.assigned_user_id = people.id
                           and c.status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')),
        'cases_resolved', (select count(*) from public.customer_care_cases c where c.organization_id = organization
                           and c.resolved_by = people.id and c.resolved_at >= period_start and c.resolved_at < period_end),
        'resolved_on_time', (select count(*) from public.customer_care_cases c where c.organization_id = organization
                             and c.resolved_by = people.id and c.resolved_at >= period_start and c.resolved_at < period_end
                             and c.resolved_at <= c.sla_due_at)) as item
      from public.profiles people
      where people.id in (select p from unnest(scope_branch_ids) b, lateral app_private.care_desk_users(organization, b) p)
      limit 1000) rows;
  else
    result := '[]'::jsonb;
  end case;
  return result;
end;
$$;
revoke all on function app_private.customer_relationship_report_rows(public.report_exports) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_report_export_payload(uuid)'::regprocedure);
  old_text text := $o$  elsif export_row.report_key like 'EXCHANGE\_%' then$o$;
  new_text text := $n$  elsif export_row.report_key like 'CARE\_%' then
    result := app_private.customer_relationship_report_rows(export_row);
  elsif export_row.report_key like 'EXCHANGE\_%' then$n$;
begin
  if position('customer_relationship_report_rows' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_report_export_payload anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ worker steps
-- crm-worker calls these with the service key: life-of-car calls every 30 minutes, deadlines every 15.
create or replace function public.run_customer_relationship_calls()
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select app_private.generate_customer_relationship_calls(null);
$$;
revoke all on function public.run_customer_relationship_calls() from public, anon, authenticated;
grant execute on function public.run_customer_relationship_calls() to service_role;

create or replace function public.run_customer_care_deadlines()
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select app_private.escalate_past_deadline_cases(null);
$$;
revoke all on function public.run_customer_care_deadlines() from public, anon, authenticated;
grant execute on function public.run_customer_care_deadlines() to service_role;
