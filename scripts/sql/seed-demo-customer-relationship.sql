-- Demo data for the Customer Relationship desk, "Go Digital Demo Motors (Test Only)" only.
-- Undo with scripts/sql/unseed-demo-customer-relationship.sql.
--
-- Before changing anything the seed writes customer_care_events rows (event 'demo_seed', which no
-- timeline shows): one per case of the organization holding the case row, and one each listing the
-- calls and the complaints it adds. Events it adds carry metadata "demo_seed_added". Run it once;
-- a second run stops with "already seeded".
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/seed-demo-customer-relationship.sql
--
-- What it gives the desk:
--   * calls after delivery for 30 recently delivered cars: day 1, 7 and 30 calls due today, overdue
--     and coming up, finished calls with answers and scores over the last eight weeks (a few not
--     satisfied, with the complaint they opened), one could-not-reach and one skipped;
--   * a birthday, a car anniversary, a first free service and an insurance renewal call due;
--   * complaints and queries at every stage: not taken, being worked, with Finance, RTO and
--     Insurance (one replied and done), past the deadline, escalated to the Sales Manager, resolved
--     and closed; the open follow-up cases the follow-up calls replace are closed;
--   * the Customer Relationship Executive owning about half of the open work.

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.profiles where email = 'customer-relationship-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'customer-relationship-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'finance-manager@demo.go-digital.invalid') as fin
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

do $check$
begin
  if (select count(*) from ctx where org is not null and mgr is not null and exe is not null and fin is not null) <> 1 then
    raise exception 'Demo organization or Customer Relationship demo users not found';
  end if;
  if exists (select 1 from public.customer_care_events event_row, ctx
             where event_row.organization_id = ctx.org and event_row.event = 'demo_seed') then
    raise exception 'Customer Relationship demo data is already seeded; run unseed-demo-customer-relationship.sql first';
  end if;
end;
$check$;

select app_private.ensure_customer_relationship_defaults(org) from ctx;

-- Snapshot every case.
insert into public.customer_care_events (organization_id, case_id, event, metadata)
select case_row.organization_id, case_row.id, 'demo_seed', jsonb_build_object('kind', 'case', 'case', to_jsonb(case_row))
from public.customer_care_cases case_row, ctx
where case_row.organization_id = ctx.org;

-- ------------------------------------------------------------------ calls after delivery
create temp table cars on commit drop as
select delivery_row.id, delivery_row.branch_id, delivery_row.customer_id, delivery_row.booking_id,
  (row_number() over (order by delivery_row.delivered_at desc, delivery_row.id) - 1)::integer as n
from public.delivery_cases delivery_row, ctx
where delivery_row.organization_id = ctx.org and delivery_row.status = 'DELIVERED'
  and delivery_row.deleted_at is null and delivery_row.customer_id is not null
  and not exists (select 1 from public.care_calls call_row where call_row.delivery_case_id = delivery_row.id)
order by delivery_row.delivered_at desc, delivery_row.id
limit 30;

-- Which calls each car has, and where each one is.
--   0-7   day 1 due (0-3 today, 4-7 one to three days overdue)
--   8-13  day 1 done; day 7 due (today, tomorrow or overdue)
--   14-19 day 1 and 7 done; day 30 due (today or coming up)
--   20-29 all three done over the last eight weeks; 22 and 26 not satisfied on day 30;
--         28's day 30 could not reach; 29's day 7 skipped
create temp table plan on commit drop as
select car.*, call_type,
  case
    when call_type = 'DAY_1' and car.n < 8 then 'DUE'
    when call_type = 'DAY_7' and car.n between 8 and 13 then 'DUE'
    when call_type = 'DAY_30' and car.n between 14 and 19 then 'DUE'
    when call_type = 'DAY_30' and car.n = 28 then 'UNREACHABLE'
    when call_type = 'DAY_7' and car.n = 29 then 'SKIPPED'
    else 'DONE'
  end as status,
  case
    when car.n < 8 then (current_date - greatest(car.n - 3, 0))
    when car.n < 14 then current_date + (car.n % 3) - 1
    when car.n < 20 then current_date + (car.n - 14) * 2
    else current_date - (car.n - 20) * 5 - case call_type when 'DAY_1' then 29 when 'DAY_7' then 23 else 0 end - 2
  end as due_on
from cars car
cross join lateral unnest(case
  when car.n < 8 then array['DAY_1']
  when car.n < 14 then array['DAY_1', 'DAY_7']
  else array['DAY_1', 'DAY_7', 'DAY_30'] end) as call_type;

-- Earlier calls of a car whose later call is due are done, a few weeks back.
update plan set due_on = case call_type when 'DAY_1' then current_date - 9 - n % 5 else current_date - 3 - n % 4 end
where status = 'DONE' and n < 20;

create temp table added_calls (id uuid, n integer, call_type text) on commit drop;
with inserted as (
  insert into public.care_calls (organization_id, branch_id, customer_id, booking_id, delivery_case_id,
    call_type, occasion_key, due_on, reason, status, assigned_user_id, claimed_at, attempts, last_attempt_at,
    last_outcome, answers, score, unhappy, remarks, skip_reason, done_at, done_by, feedback_sent_at,
    feedback_channel, created_at, updated_at)
  select ctx.org, plan.branch_id, plan.customer_id, plan.booking_id, plan.id, plan.call_type,
    plan.call_type || ':' || plan.id, plan.due_on,
    case plan.call_type when 'DAY_1' then 'Welcome call, the day after delivery'
      when 'DAY_7' then 'A week with the car' else 'Satisfaction call, a month after delivery' end,
    plan.status,
    case when plan.status = 'DUE' and plan.n % 4 = 3 then null
         when plan.n % 2 = 0 then ctx.exe else ctx.mgr end,
    case when plan.status = 'DUE' and plan.n % 4 = 3 then null else plan.due_on::timestamptz end,
    case plan.status when 'DONE' then 1 when 'UNREACHABLE' then 3 when 'DUE' then (plan.n % 5 = 1)::integer else 0 end,
    case when plan.status <> 'DUE' or plan.n % 5 = 1 then plan.due_on + time '11:30' end,
    case plan.status when 'DONE' then 'SPOKE' when 'UNREACHABLE' then 'NOT_REACHABLE'
      when 'SKIPPED' then 'DECLINED' else case when plan.n % 5 = 1 then 'NOT_REACHABLE' end end,
    case when plan.status <> 'DONE' then '{}'::jsonb
      when plan.call_type = 'DAY_1' then jsonb_build_object('HANDOVER_EXPLAINED', 'YES', 'DOCUMENTS_RECEIVED', 'YES',
        'DELIVERY_ON_TIME', case when plan.n % 7 = 0 then 'NO' else 'YES' end, 'CAR_CLEAN', 'YES',
        'SALES_EXPERIENCE', 3 + plan.n % 3)
      when plan.call_type = 'DAY_7' then jsonb_build_object('CAR_RUNNING_WELL', 'YES', 'ACCESSORIES_FITTED', 'YES',
        'NUMBER_PLATE', case when plan.n % 6 = 0 then 'NO' else 'YES' end, 'APP_SETUP', 'YES')
      else jsonb_build_object('RC_RECEIVED', case when plan.n = 22 then 'NO' else 'YES' end,
        'LOAN_DOCUMENTS', case when plan.n = 26 then 'NO' else 'YES' end, 'FIRST_SERVICE_INFO', 'YES',
        'OVERALL', case when plan.n in (22, 26) then 2 else 4 + plan.n % 2 end, 'RECOMMEND', 'YES',
        'ANY_ISSUE', case plan.n when 22 then 'RC not received yet, it has been over a month'
                                 when 26 then 'Loan closure papers not given' end)
    end,
    case when plan.status <> 'DONE' then null
         when plan.call_type = 'DAY_30' and plan.n in (22, 26) then 4 + plan.n % 3
         else 7 + (plan.n + length(plan.call_type)) % 4 end,
    plan.status = 'DONE' and plan.call_type = 'DAY_30' and plan.n in (22, 26),
    case when plan.status = 'DONE' then case when plan.call_type = 'DAY_30' and plan.n in (22, 26)
      then 'Customer upset, complaint opened' else 'Happy with the car' end end,
    case when plan.status = 'SKIPPED' then 'Customer asked not to be called' end,
    case when plan.status in ('DONE', 'UNREACHABLE', 'SKIPPED') then plan.due_on + time '11:45' end,
    case when plan.status in ('DONE', 'UNREACHABLE', 'SKIPPED') then case when plan.n % 2 = 0 then ctx.exe else ctx.mgr end end,
    case when plan.status = 'DONE' and plan.call_type = 'DAY_1' then plan.due_on + time '11:50' end,
    case when plan.status = 'DONE' and plan.call_type = 'DAY_1' then 'MANUAL' end,
    plan.due_on - 1 + time '09:00', now()
  from plan, ctx
  returning id, delivery_case_id, call_type
)
insert into added_calls select inserted.id, cars.n, inserted.call_type
from inserted join cars on cars.id = inserted.delivery_case_id;

-- A birthday, a car anniversary, a first free service and an insurance renewal call, due today
-- or tomorrow, on four older delivered cars.
with older as (
  select delivery_row.*, row_number() over (order by delivery_row.delivered_at, delivery_row.id) as k
  from public.delivery_cases delivery_row, ctx
  where delivery_row.organization_id = ctx.org and delivery_row.status = 'DELIVERED'
    and delivery_row.deleted_at is null and delivery_row.customer_id is not null
    and delivery_row.id not in (select id from cars)
  limit 4
), inserted as (
  insert into public.care_calls (organization_id, branch_id, customer_id, booking_id, delivery_case_id,
    call_type, occasion_key, due_on, reason, assigned_user_id, claimed_at)
  select ctx.org, older.branch_id, older.customer_id, older.booking_id, older.id,
    (array['BIRTHDAY', 'DELIVERY_ANNIVERSARY', 'FIRST_SERVICE', 'INSURANCE_RENEWAL'])[older.k],
    (array['BIRTHDAY', 'DELIVERY_ANNIVERSARY', 'FIRST_SERVICE', 'INSURANCE_RENEWAL'])[older.k]
      || ':demo:' || older.id,
    current_date + (older.k % 2)::integer,
    (array['Birthday on ' || to_char(current_date, 'DD Mon'),
           'Car delivered on ' || to_char(older.delivered_at, 'DD Mon YYYY') || ': 1 year(s) with us',
           'First free service due on ' || to_char(current_date + 3, 'DD Mon YYYY'),
           'Insurance due for renewal on ' || to_char(current_date + 30, 'DD Mon YYYY')])[older.k],
    case when older.k % 2 = 1 then ctx.exe end,
    case when older.k % 2 = 1 then now() end
  from older, ctx
  returning id
)
insert into added_calls select id, -1, null from inserted;

insert into public.customer_care_events (organization_id, call_id, event, metadata)
select ctx.org, min(added_calls.id::text)::uuid, 'demo_seed', jsonb_build_object('kind', 'calls', 'ids', jsonb_agg(added_calls.id))
from added_calls, ctx group by ctx.org;

-- Timeline lines for the calls.
insert into public.customer_care_events (organization_id, call_id, event, actor_id, note, metadata, created_at)
select call_row.organization_id, call_row.id,
  case call_row.status when 'DONE' then 'done' when 'UNREACHABLE' then 'unreachable' else 'skipped' end,
  call_row.done_by,
  case call_row.status when 'DONE' then 'Spoke to the customer, score ' || call_row.score || '/10'
    when 'UNREACHABLE' then 'Not reachable after 3 tries' else call_row.skip_reason end,
  '{"demo_seed_added": true}'::jsonb, call_row.done_at
from public.care_calls call_row join added_calls on added_calls.id = call_row.id
where call_row.status in ('DONE', 'UNREACHABLE', 'SKIPPED');

insert into public.customer_care_events (organization_id, call_id, event, actor_id, note, metadata, created_at)
select call_row.organization_id, call_row.id, 'feedback_sent', call_row.done_by, 'Feedback link shared by hand',
  '{"demo_seed_added": true}'::jsonb, call_row.feedback_sent_at
from public.care_calls call_row join added_calls on added_calls.id = call_row.id
where call_row.feedback_sent_at is not null;

-- The two calls that were not satisfied opened a complaint each.
create temp table call_cases (call_id uuid, case_id uuid) on commit drop;
with unhappy as (
  select call_row.*, added_calls.n from public.care_calls call_row join added_calls on added_calls.id = call_row.id
  where call_row.unhappy
), inserted as (
  insert into public.customer_care_cases (organization_id, branch_id, customer_id, booking_id, case_type, priority,
    status, assigned_user_id, subject, description, category, channel, department, sla_due_at, created_by,
    source_call_id, claimed_at, created_at, last_activity_at)
  select unhappy.organization_id, unhappy.branch_id, unhappy.customer_id, unhappy.booking_id, 'COMPLAINT', 'HIGH',
    'IN_PROGRESS', unhappy.done_by, 'Not satisfied on follow-up call',
    unhappy.answers ->> 'ANY_ISSUE', case unhappy.n when 22 then 'Registration / RC' else 'Finance / loan' end,
    'FOLLOWUP_CALL', case unhappy.n when 22 then 'RTO' else 'FINANCE' end,
    unhappy.done_at + interval '24 hours', unhappy.done_by, unhappy.id, unhappy.done_at, unhappy.done_at,
    unhappy.done_at
  from unhappy
  returning id, source_call_id
)
insert into call_cases select source_call_id, id from inserted;

update public.care_calls call_row set case_id = call_cases.case_id
from call_cases where call_cases.call_id = call_row.id;

insert into public.customer_care_events (organization_id, case_id, event, metadata)
select ctx.org, min(call_cases.case_id::text)::uuid, 'demo_seed', jsonb_build_object('kind', 'cases', 'ids', jsonb_agg(call_cases.case_id))
from call_cases, ctx group by ctx.org;

-- ------------------------------------------------------------------ cases
-- The open follow-up cases the follow-up calls replace.
update public.customer_care_cases case_row
set status = 'CLOSED', closed_at = now(), closed_by = ctx.mgr, resolved_at = coalesce(case_row.resolved_at, now()),
  resolved_by = coalesce(case_row.resolved_by, ctx.mgr),
  close_reason = 'Replaced by the follow-up calls after delivery', version = case_row.version + 1
from ctx
where case_row.organization_id = ctx.org and case_row.case_type = 'DELIVERY_FOLLOWUP'
  and case_row.status in ('NEW', 'IN_PROGRESS');

-- Complaints, queries and feedback cases at every stage.
create temp table staged on commit drop as
select case_row.id, (row_number() over (order by case_row.created_at, case_row.id) - 1)::integer as n
from public.customer_care_cases case_row, ctx
where case_row.organization_id = ctx.org and case_row.deleted_at is null
  and case_row.case_type in ('COMPLAINT', 'DOCUMENTATION_QUERY', 'FEEDBACK', 'SALES_EXPERIENCE', 'OTHER')
  and case_row.id not in (select case_id from call_cases);

update public.customer_care_cases case_row
set category = coalesce(case_row.category,
      (array['Delivery delay', 'Registration / RC', 'Finance / loan', 'Insurance', 'Accessories',
             'Documents', 'Sales experience', 'Vehicle issue'])[1 + staged.n % 8]),
    priority = (array['NORMAL', 'HIGH', 'NORMAL', 'URGENT', 'LOW', 'NORMAL', 'HIGH', 'NORMAL'])[1 + staged.n % 8],
    created_at = now() - make_interval(hours => 3 + staged.n % 8 + 4 * (staged.n % 3)),
    deadline_breached_at = null, escalated_at = null, escalation_id = null,
    first_contacted_at = null,
    status = (array['WITH_DEPARTMENT', 'WITH_DEPARTMENT', 'IN_PROGRESS', 'IN_PROGRESS', 'NEW', 'IN_PROGRESS',
                    'RESOLVED', 'CLOSED'])[1 + staged.n % 8],
    assigned_user_id = case when staged.n % 8 = 4 then null when staged.n % 2 = 0 then ctx.exe else ctx.mgr end,
    claimed_at = case when staged.n % 8 = 4 then null else now() - interval '2 hours' end,
    department = case staged.n % 8 when 0 then 'FINANCE' when 1 then 'RTO' when 2 then 'INSURANCE' end,
    department_sent_at = case when staged.n % 8 in (0, 1, 2) then now() - make_interval(hours => 1 + staged.n % 3) end,
    department_sent_by = case when staged.n % 8 in (0, 1, 2) then ctx.mgr end,
    department_note = case staged.n % 8
      when 0 then 'Customer has not received the loan sanction letter copy. Please share it.'
      when 1 then 'RC not received after 40 days. Please check with the RTO agent and give a date.'
      when 2 then 'Policy copy has the wrong engine number. Please get it corrected.' end,
    department_reply = case when staged.n % 8 = 2 then 'Endorsement done, corrected policy mailed to the customer.' end,
    department_replied_at = case when staged.n % 8 = 2 then now() - interval '30 minutes' end,
    department_done_at = case when staged.n % 8 = 2 then now() - interval '30 minutes' end,
    next_followup_at = case when staged.n % 8 = 5 then now() + interval '1 day' end,
    followup_note = case when staged.n % 8 = 5 then 'Customer asked to call after 5 pm' end,
    resolution = case when staged.n % 8 in (6, 7) then 'Issue sorted, customer confirmed on call.' end,
    customer_confirmed = case when staged.n % 8 in (6, 7) then true end,
    resolved_at = case when staged.n % 8 in (6, 7) then now() - interval '1 hour' end,
    resolved_by = case when staged.n % 8 in (6, 7) then ctx.exe end,
    closed_at = case when staged.n % 8 = 7 then now() - interval '20 minutes' else null end,
    closed_by = case when staged.n % 8 = 7 then ctx.mgr end,
    close_reason = case when staged.n % 8 = 7 then 'Customer satisfied' end,
    -- Resolved and closed complaints carry why they happened, for the root-cause chart.
    root_cause = case when staged.n % 8 in (6, 7) and case_row.case_type = 'COMPLAINT' then
      (array['DEPARTMENT_DELAY', 'COMMUNICATION_GAP', 'DOCUMENTATION_ERROR', 'DEPARTMENT_DELAY',
             'PROCESS_NOT_FOLLOWED', 'VEHICLE_DEFECT', 'STAFF_BEHAVIOUR', 'CUSTOMER_EXPECTATION'])[1 + (staged.n / 8) % 8] end,
    corrective_action = case when staged.n % 8 in (6, 7) and case_row.case_type = 'COMPLAINT' then
      (array['RTO desk shares the RC courier number the day it is sent.',
             'Consultant confirms the delivery checklist with the customer on WhatsApp.',
             'Documents checked by a second person before handover.',
             'Finance sends loan papers within 7 days of delivery.',
             'PDI sign-off made compulsory before the car is marked ready.',
             'Raised with the workshop; part replaced under warranty.',
             'Consultant coached on handover etiquette.',
             'Delivery timelines explained at booking.'])[1 + (staged.n / 8) % 8] end,
    version = case_row.version + 1
from staged, ctx
where staged.id = case_row.id;

-- Deadlines from the priority; every fourth case with the department is past it, and the urgent
-- ones being worked are past twice their deadline so the Sales Manager gets them.
update public.customer_care_cases case_row
set sla_due_at = case_row.created_at + make_interval(hours => case case_row.priority
      when 'URGENT' then 4 when 'HIGH' then 24 when 'LOW' then 72 else 48 end),
    last_activity_at = greatest(case_row.created_at, coalesce(case_row.department_sent_at, case_row.created_at))
from staged where staged.id = case_row.id;

update public.customer_care_cases case_row
set sla_due_at = now() - interval '20 hours', created_at = now() - interval '62 hours'
from staged where staged.id = case_row.id and staged.n % 8 = 1;

update public.customer_care_cases case_row
set sla_due_at = now() - interval '3 days', created_at = now() - interval '5 days'
from staged where staged.id = case_row.id and staged.n % 8 = 3;

update public.customer_care_cases case_row
set first_contacted_at = case_row.created_at + interval '1 hour'
from staged where staged.id = case_row.id and case_row.status <> 'NEW';

-- Timeline lines.
insert into public.customer_care_events (organization_id, case_id, event, to_status, actor_id, note, metadata, created_at)
select case_row.organization_id, case_row.id, 'opened', 'NEW', case_row.created_by, case_row.subject,
  '{"demo_seed_added": true}'::jsonb, case_row.created_at
from public.customer_care_cases case_row
where (case_row.id in (select id from staged) or case_row.id in (select case_id from call_cases))
  and not exists (select 1 from public.customer_care_events event_row
                  where event_row.case_id = case_row.id and event_row.event = 'opened');

insert into public.customer_care_events (organization_id, case_id, event, to_status, actor_id, note, metadata, created_at)
select case_row.organization_id, case_row.id, 'sent_to_department', 'WITH_DEPARTMENT', case_row.department_sent_by,
  case_row.department_note, jsonb_build_object('demo_seed_added', true, 'department', case_row.department),
  case_row.department_sent_at
from public.customer_care_cases case_row join staged on staged.id = case_row.id
where case_row.department_sent_at is not null;

insert into public.customer_care_events (organization_id, case_id, event, from_status, to_status, actor_id, note, metadata, created_at)
select case_row.organization_id, case_row.id, 'department_done', 'WITH_DEPARTMENT', 'IN_PROGRESS', ctx.fin,
  case_row.department_reply, '{"demo_seed_added": true}'::jsonb, case_row.department_done_at
from public.customer_care_cases case_row join staged on staged.id = case_row.id, ctx
where case_row.department_done_at is not null;

insert into public.customer_care_events (organization_id, case_id, event, to_status, actor_id, note, metadata, created_at)
select case_row.organization_id, case_row.id, 'resolved', 'RESOLVED', case_row.resolved_by, case_row.resolution,
  '{"demo_seed_added": true}'::jsonb, case_row.resolved_at
from public.customer_care_cases case_row join staged on staged.id = case_row.id
where case_row.resolved_at is not null;

insert into public.customer_care_events (organization_id, case_id, event, from_status, to_status, actor_id, note, metadata, created_at)
select case_row.organization_id, case_row.id, 'closed', 'RESOLVED', 'CLOSED', case_row.closed_by,
  case_row.close_reason, '{"demo_seed_added": true}'::jsonb, case_row.closed_at
from public.customer_care_cases case_row join staged on staged.id = case_row.id
where case_row.closed_at is not null and case_row.case_type <> 'DELIVERY_FOLLOWUP';

-- Mark the past-deadline cases and escalate the ones past twice their deadline, as the worker does
-- every 15 minutes.
select app_private.escalate_past_deadline_cases(org) from ctx;

-- Events the escalation wrote are the seed's too.
update public.customer_care_events event_row
set metadata = event_row.metadata || '{"demo_seed_added": true}'::jsonb
from ctx
where event_row.organization_id = ctx.org and event_row.event in ('deadline_passed', 'escalated')
  and event_row.created_at >= now() - interval '1 minute';

select
  (select count(*) from added_calls) as calls_added,
  (select count(*) from call_cases) as complaints_from_calls,
  (select count(*) from staged) as cases_staged,
  (select count(*) from public.customer_care_cases case_row, ctx
   where case_row.organization_id = ctx.org and case_row.escalated_at is not null
     and case_row.status not in ('RESOLVED', 'CLOSED')) as escalated_open;

commit;
