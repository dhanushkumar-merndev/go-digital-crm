-- Customer Relationship: where calls and complaints come from (owner plan 2026-12-16).
--
-- 1. A car delivered -> three calls after delivery (day 1, 7, 30), unassigned, in the delivery branch.
--    Cars delivered in the last 30 days get the calls still ahead of them.
-- 2. generate_customer_relationship_calls(), run by the worker every 30 minutes: birthday, wedding
--    anniversary, the car's anniversary, the first free service and insurance renewals, each due in
--    the next 7 days and made once (occasion_key). A renewal call is dropped when the renewal is done.
-- 3. escalate_past_deadline_cases(), run every 15 minutes: a complaint past its deadline is flagged
--    to the Customer Relationship Manager; past twice its deadline it is escalated to the branch's
--    Sales Manager (an escalations row, which the Sales Manager's Escalations page reads).
-- 4. Every new case is put on the timeline and the desk is told; a low feedback rating keeps opening
--    a complaint, now with the deadline from Settings and the feedback it came from.

-- ------------------------------------------------------------------ 1. calls after delivery
create or replace function app_private.create_delivery_care_calls(target_delivery_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  delivery_row public.delivery_cases%rowtype;
  settings public.customer_relationship_settings%rowtype;
  delivered_on date;
  made integer := 0;
  added integer;
begin
  select * into delivery_row from public.delivery_cases where id = target_delivery_id;
  if not found or delivery_row.status <> 'DELIVERED' or delivery_row.customer_id is null
     or delivery_row.deleted_at is not null then
    return 0;
  end if;
  perform app_private.ensure_customer_relationship_defaults(delivery_row.organization_id);
  select * into settings from public.customer_relationship_settings where organization_id = delivery_row.organization_id;
  delivered_on := (coalesce(delivery_row.delivered_at, now()) at time zone 'Asia/Kolkata')::date;
  insert into public.care_calls (organization_id, branch_id, customer_id, booking_id, delivery_case_id,
    call_type, occasion_key, due_on, reason)
  select delivery_row.organization_id, delivery_row.branch_id, delivery_row.customer_id, delivery_row.booking_id,
    delivery_row.id, step.call_type, step.call_type || ':' || delivery_row.id, delivered_on + step.after_days,
    step.reason || to_char(delivered_on, 'DD Mon YYYY')
  from (values
    ('DAY_1', settings.day1_after, 'Thank-you call after delivery on '),
    ('DAY_7', settings.day7_after, 'Check call, a week after delivery on '),
    ('DAY_30', settings.day30_after, 'Satisfaction call, a month after delivery on ')
  ) as step(call_type, after_days, reason)
  -- Backfill: a call more than three days past is not worth making any more.
  where delivered_on + step.after_days >= (now() at time zone 'Asia/Kolkata')::date - 3
  on conflict (organization_id, occasion_key) do nothing;
  get diagnostics added = row_count;
  made := made + added;
  return made;
end;
$$;
revoke all on function app_private.create_delivery_care_calls(uuid) from public, anon, authenticated;

create or replace function app_private.delivery_care_calls_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'DELIVERED' and (tg_op = 'INSERT' or old.status is distinct from 'DELIVERED') then
    perform app_private.create_delivery_care_calls(new.id);
  end if;
  return new;
end;
$$;
revoke all on function app_private.delivery_care_calls_trigger() from public, anon, authenticated;
drop trigger if exists delivery_cases_care_calls on public.delivery_cases;
create trigger delivery_cases_care_calls after insert or update of status on public.delivery_cases
  for each row execute function app_private.delivery_care_calls_trigger();

do $$
declare
  target uuid;
begin
  for target in select id from public.delivery_cases
                where status = 'DELIVERED' and deleted_at is null
                  and delivered_at >= now() - interval '33 days' loop
    perform app_private.create_delivery_care_calls(target);
  end loop;
end;
$$;

-- ------------------------------------------------------------------ 2. calls through the car's life
-- The customer's latest delivered car, which says which branch looks after them.
create or replace function app_private.care_customer_home(target_organization_id uuid, target_customer_id uuid)
returns public.delivery_cases
language sql
stable
security definer
set search_path = ''
as $$
  select delivery_row.* from public.delivery_cases delivery_row
  where delivery_row.organization_id = target_organization_id and delivery_row.customer_id = target_customer_id
    and delivery_row.status = 'DELIVERED' and delivery_row.deleted_at is null
  order by delivery_row.delivered_at desc nulls last limit 1;
$$;
revoke all on function app_private.care_customer_home(uuid, uuid) from public, anon, authenticated;

create or replace function app_private.generate_customer_relationship_calls(target_organization_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  today date := (now() at time zone 'Asia/Kolkata')::date;
  horizon date := (now() at time zone 'Asia/Kolkata')::date + 7;
  made integer := 0;
  dropped integer := 0;
  added integer;
begin
  -- Birthdays and wedding anniversaries, from the customer's custom fields, for customers who
  -- bought a car here.
  insert into public.care_calls (organization_id, branch_id, customer_id, booking_id, delivery_case_id,
    call_type, occasion_key, due_on, reason)
  select occasion.organization_id, home.branch_id, occasion.customer_id, home.booking_id, home.id,
    occasion.call_type,
    occasion.call_type || ':' || occasion.customer_id || ':' || extract(year from occasion.due_on)::integer,
    occasion.due_on,
    case occasion.call_type when 'BIRTHDAY' then 'Birthday on ' else 'Wedding anniversary on ' end
      || to_char(occasion.due_on, 'DD Mon')
  from (
    select value_row.organization_id, value_row.resource_id as customer_id,
      case definition_row.field_key when 'date_of_birth' then 'BIRTHDAY' else 'WEDDING_ANNIVERSARY' end as call_type,
      app_private.care_next_occurrence((value_row.value #>> '{}')::date, today) as due_on
    from public.custom_field_values value_row
    join public.custom_field_definitions definition_row on definition_row.id = value_row.definition_id
    join public.customer_relationship_settings settings on settings.organization_id = value_row.organization_id
    where definition_row.module = 'CUSTOMERS' and definition_row.active
      and definition_row.field_key in ('date_of_birth', 'wedding_anniversary')
      and value_row.resource_type = 'CUSTOMER'
      and jsonb_typeof(value_row.value) = 'string' and (value_row.value #>> '{}') ~ '^\d{4}-\d{2}-\d{2}$'
      and (target_organization_id is null or value_row.organization_id = target_organization_id)
      and ((definition_row.field_key = 'date_of_birth' and settings.birthday_calls)
           or (definition_row.field_key = 'wedding_anniversary' and settings.anniversary_calls))
  ) occasion
  cross join lateral app_private.care_customer_home(occasion.organization_id, occasion.customer_id) home
  where occasion.due_on between today and horizon and home.id is not null
  on conflict (organization_id, occasion_key) do nothing;
  get diagnostics added = row_count;
  made := made + added;

  -- The car's anniversary, each year after delivery.
  insert into public.care_calls (organization_id, branch_id, customer_id, booking_id, delivery_case_id,
    call_type, occasion_key, due_on, reason)
  select delivery_row.organization_id, delivery_row.branch_id, delivery_row.customer_id, delivery_row.booking_id,
    delivery_row.id, 'DELIVERY_ANNIVERSARY',
    'DELIVERY_ANNIVERSARY:' || delivery_row.id || ':' || extract(year from occasion.due_on)::integer,
    occasion.due_on,
    'Car delivered on ' || to_char(occasion.delivered_on, 'DD Mon YYYY') || ': '
      || (extract(year from occasion.due_on)::integer - extract(year from occasion.delivered_on)::integer)
      || ' year(s) with us'
  from public.delivery_cases delivery_row
  join public.customer_relationship_settings settings on settings.organization_id = delivery_row.organization_id
  cross join lateral (
    select (delivery_row.delivered_at at time zone 'Asia/Kolkata')::date as delivered_on
  ) delivered
  cross join lateral (
    select delivered.delivered_on,
      app_private.care_next_occurrence(delivered.delivered_on, greatest(today, delivered.delivered_on + 300)) as due_on
  ) occasion
  where delivery_row.status = 'DELIVERED' and delivery_row.deleted_at is null and delivery_row.customer_id is not null
    and delivery_row.delivered_at is not null and settings.delivery_anniversary_calls
    and (target_organization_id is null or delivery_row.organization_id = target_organization_id)
    and occasion.due_on between today and horizon
  on conflict (organization_id, occasion_key) do nothing;
  get diagnostics added = row_count;
  made := made + added;

  -- The first free service: the date Delivery wrote down, else N days after delivery. The call is
  -- made a few days before, so the customer can book it.
  insert into public.care_calls (organization_id, branch_id, customer_id, booking_id, delivery_case_id,
    call_type, occasion_key, due_on, reason)
  select delivery_row.organization_id, delivery_row.branch_id, delivery_row.customer_id, delivery_row.booking_id,
    delivery_row.id, 'FIRST_SERVICE', 'FIRST_SERVICE:' || delivery_row.id,
    greatest(service.due_date - 3, today),
    'First free service due on ' || to_char(service.due_date, 'DD Mon YYYY')
  from public.delivery_cases delivery_row
  join public.customer_relationship_settings settings on settings.organization_id = delivery_row.organization_id
  cross join lateral (
    select coalesce(delivery_row.first_service_due,
      (delivery_row.delivered_at at time zone 'Asia/Kolkata')::date + settings.first_service_days) as due_date
  ) service
  where delivery_row.status = 'DELIVERED' and delivery_row.deleted_at is null and delivery_row.customer_id is not null
    and delivery_row.delivered_at is not null and settings.service_calls
    and (target_organization_id is null or delivery_row.organization_id = target_organization_id)
    and service.due_date - 3 <= horizon and service.due_date >= today
  on conflict (organization_id, occasion_key) do nothing;
  get diagnostics added = row_count;
  made := made + added;

  -- Insurance renewals the Insurance desk has not started yet.
  insert into public.care_calls (organization_id, branch_id, customer_id, booking_id, insurance_renewal_id,
    call_type, occasion_key, due_on, reason)
  select renewal_row.organization_id, insurance_row.branch_id, insurance_row.customer_id, insurance_row.booking_id,
    renewal_row.id, 'INSURANCE_RENEWAL', 'INSURANCE_RENEWAL:' || renewal_row.id,
    greatest(renewal_row.due_date - settings.renewal_days_before, today),
    'Insurance due for renewal on ' || to_char(renewal_row.due_date, 'DD Mon YYYY')
  from public.insurance_renewals renewal_row
  join public.insurance_cases insurance_row on insurance_row.id = renewal_row.insurance_case_id
  join public.customer_relationship_settings settings on settings.organization_id = renewal_row.organization_id
  where renewal_row.status = 'DUE' and insurance_row.customer_id is not null and settings.renewal_calls
    and (target_organization_id is null or renewal_row.organization_id = target_organization_id)
    and renewal_row.due_date - settings.renewal_days_before <= horizon and renewal_row.due_date >= today
  on conflict (organization_id, occasion_key) do nothing;
  get diagnostics added = row_count;
  made := made + added;

  -- A renewal the Insurance desk has already worked no longer needs a call.
  with dropped_calls as (
    update public.care_calls call_row
    set status = 'CANCELLED', skip_reason = 'Insurance desk already working the renewal',
        version = call_row.version + 1, updated_at = now()
    from public.insurance_renewals renewal_row
    where call_row.insurance_renewal_id = renewal_row.id and call_row.status = 'DUE'
      and renewal_row.status <> 'DUE'
      and (target_organization_id is null or call_row.organization_id = target_organization_id)
    returning call_row.id, call_row.organization_id
  )
  insert into public.customer_care_events (organization_id, call_id, event, from_status, to_status, note)
  select organization_id, id, 'cancelled', 'DUE', 'CANCELLED', 'Insurance desk already working the renewal'
  from dropped_calls;
  get diagnostics dropped = row_count;

  return jsonb_build_object('created', made, 'cancelled', dropped);
end;
$$;
revoke all on function app_private.generate_customer_relationship_calls(uuid) from public, anon, authenticated;
grant execute on function app_private.generate_customer_relationship_calls(uuid) to service_role;

-- ------------------------------------------------------------------ 3. deadlines
create or replace function app_private.escalate_past_deadline_cases(target_organization_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  case_row public.customer_care_cases%rowtype;
  breached integer := 0;
  escalated integer := 0;
  manager uuid;
  escalation uuid;
  customer_name text;
begin
  for case_row in
    select * from public.customer_care_cases
    where deleted_at is null and status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')
      and sla_due_at < now() and deadline_breached_at is null
      and (target_organization_id is null or organization_id = target_organization_id)
    order by sla_due_at limit 500 for update skip locked
  loop
    update public.customer_care_cases set deadline_breached_at = now() where id = case_row.id;
    select full_name into customer_name from public.customers where id = case_row.customer_id;
    perform app_private.log_care_event(case_row.organization_id, case_row.id, null, 'deadline_passed',
      case_row.status, case_row.status, 'Past the deadline of ' || to_char(case_row.sla_due_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI'));
    perform app_private.notify_customer_relationship(case_row.organization_id,
      array(select app_private.care_desk_users(case_row.organization_id, case_row.branch_id, true))
        || case_row.assigned_user_id,
      'deadline_passed', 'Complaint past its deadline',
      case_row.case_number || ' (' || coalesce(customer_name, 'customer') || ') is past its deadline.',
      'customer_care_case', case_row.id, 'deadline');
    breached := breached + 1;
  end loop;

  -- Twice the deadline and still open: the branch's Sales Manager takes it up.
  for case_row in
    select * from public.customer_care_cases
    where deleted_at is null and status in ('NEW', 'IN_PROGRESS', 'WITH_DEPARTMENT')
      and escalated_at is null and sla_due_at < now()
      and now() > sla_due_at + greatest(sla_due_at - created_at, interval '1 hour')
      and (target_organization_id is null or organization_id = target_organization_id)
    order by sla_due_at limit 500 for update skip locked
  loop
    escalation := null;
    select person into manager from app_private.care_department_managers(case_row.organization_id, case_row.branch_id, 'SALES') person limit 1;
    select full_name into customer_name from public.customers where id = case_row.customer_id;
    -- An escalation already open for this case (raised by hand) is the one; no second row.
    select id into escalation from public.escalations
    where organization_id = case_row.organization_id and customer_case_id = case_row.id and status = 'OPEN'
    limit 1;
    if escalation is null then
    insert into public.escalations (organization_id, branch_id, resource_type, resource_id, assigned_user_id,
      reason, severity, status, customer_case_id)
    values (case_row.organization_id, case_row.branch_id, 'customer_care_case', case_row.id, manager,
      left('Customer complaint ' || case_row.case_number || ' (' || coalesce(customer_name, 'customer') || ', '
        || coalesce(case_row.category, 'complaint') || ') is still open at twice its deadline'
        || coalesce('; with ' || app_private.care_department_label(case_row.department), '') || '.', 1000),
      case case_row.priority when 'URGENT' then 'CRITICAL' when 'HIGH' then 'HIGH' when 'LOW' then 'LOW' else 'MEDIUM' end,
      'OPEN', case_row.id)
    returning id into escalation;
    end if;
    update public.customer_care_cases set escalated_at = now(), escalation_id = escalation,
      deadline_breached_at = coalesce(deadline_breached_at, now())
    where id = case_row.id;
    perform app_private.log_care_event(case_row.organization_id, case_row.id, null, 'escalated',
      case_row.status, case_row.status, 'Escalated to the Sales Manager at twice the deadline',
      jsonb_build_object('escalation_id', escalation));
    perform app_private.notify_customer_relationship(case_row.organization_id,
      array(select app_private.care_department_managers(case_row.organization_id, case_row.branch_id, 'SALES'))
        || array(select app_private.care_desk_users(case_row.organization_id, case_row.branch_id, true)),
      'escalated', 'Customer complaint escalated',
      case_row.case_number || ' (' || coalesce(customer_name, 'customer') || ') is still open at twice its deadline.',
      'customer_care_case', case_row.id, 'escalated');
    escalated := escalated + 1;
  end loop;
  return jsonb_build_object('breached', breached, 'escalated', escalated);
end;
$$;
revoke all on function app_private.escalate_past_deadline_cases(uuid) from public, anon, authenticated;
grant execute on function app_private.escalate_past_deadline_cases(uuid) to service_role;

-- ------------------------------------------------------------------ 4. a new case
-- Every case, whoever opened it, starts its timeline here and the desk (or its owner) hears of it.
create or replace function app_private.customer_care_case_opened()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  customer_name text;
begin
  select full_name into customer_name from public.customers where id = new.customer_id;
  insert into public.customer_care_events (organization_id, case_id, event, to_status, actor_id, note, metadata)
  values (new.organization_id, new.id, 'opened', new.status, coalesce(auth.uid(), new.created_by),
    left(new.subject, 2000), jsonb_build_object('channel', new.channel, 'category', new.category,
      'source_call_id', new.source_call_id, 'source_feedback_id', new.source_feedback_id));
  insert into public.activities (organization_id, customer_id, activity_type, actor_id, metadata)
  values (new.organization_id, new.customer_id, 'CUSTOMER_CARE_CASE_OPENED', auth.uid(),
    jsonb_build_object('case_id', new.id, 'case_number', new.case_number, 'title',
      case when new.case_type = 'COMPLAINT' then 'Complaint registered' else 'Customer query registered' end,
      'detail', new.subject));
  perform app_private.notify_customer_relationship(new.organization_id,
    case when new.assigned_user_id is not null then array[new.assigned_user_id]
         else array(select app_private.care_desk_users(new.organization_id, new.branch_id)) end,
    'opened', case when new.case_type = 'COMPLAINT' then 'New complaint' else 'New customer case' end,
    new.case_number || ' · ' || coalesce(customer_name, 'Customer') || ': ' || new.subject,
    'customer_care_case', new.id, 'opened');
  return new;
end;
$$;
revoke all on function app_private.customer_care_case_opened() from public, anon, authenticated;
drop trigger if exists customer_care_cases_opened on public.customer_care_cases;
create trigger customer_care_cases_opened after insert on public.customer_care_cases
  for each row execute function app_private.customer_care_case_opened();

-- A low feedback rating opens a complaint with the deadline from Settings, numbered like the rest,
-- tied to the feedback (and through it, to the call that sent the link).
do $patch$
declare
  definition text := pg_get_functiondef('app_private.route_completed_customer_feedback()'::regprocedure);
  old_columns text := $o$case_number,case_type,priority,status,subject,description,sla_due_at,created_by)$o$;
  new_columns text := $n$case_number,case_type,priority,status,subject,description,sla_due_at,created_by,source_feedback_id,channel,category,source_call_id)$n$;
  old_values text := $o$'Customer feedback requires follow-up',left(description,4000),now()+interval '8 hours',case_creator);$o$;
  new_values text := $n$'Customer feedback requires follow-up',left(description,4000),app_private.care_deadline(new.organization_id,'HIGH'),case_creator,
        new.id,'FEEDBACK_FORM','Low feedback rating',
        (select call_row.id from public.care_calls call_row where call_row.feedback_request_id = new.id limit 1));$n$;
begin
  if position('source_feedback_id,channel,category' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_columns), 1) <> 2
     or array_length(string_to_array(definition, old_values), 1) <> 2 then
    raise exception 'route_completed_customer_feedback anchors not found once';
  end if;
  execute replace(replace(definition, old_columns, new_columns), old_values, new_values);
end;
$patch$;
