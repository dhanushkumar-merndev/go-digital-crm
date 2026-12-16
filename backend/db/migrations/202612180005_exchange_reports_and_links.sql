-- Exchange desk: My Performance, reports, the Sales card, Delivery's rules and the places outside
-- the desk that knew the old exchange statuses (owner plan 2026-12-16). Shared functions are
-- patched from their live definition; each anchor must match exactly once, and a patch already
-- applied is skipped.
--
--   * status helpers learn PICKED_UP and COMPLETED (the old car is in the dealer's hands / name),
--   * the old operations desk refuses Exchange (USE_EXCHANGE_DESK),
--   * the Exchange Executive gets Reports,
--   * Delivery counts an accepted exchange as money to come and will not hand over the new car
--     until the old one is taken in (DELIVERY_NEEDS_EXCHANGE_CAR),
--   * reports: register, open cases, offers and conversion, papers and RC transfers, loan payoffs,
--     approvals (Exchange Manager only).

-- ------------------------------------------------------------------ shared status helpers
do $patch$
declare
  definition text := pg_get_functiondef('app_private.operational_case_status_valid(text,text)'::regprocedure);
  old_text text := $o$      'DRAFT', 'REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED',
      'ACCEPTED', 'REJECTED', 'CANCELLED'$o$;
  new_text text := $n$      'DRAFT', 'REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED',
      'ACCEPTED', 'PICKED_UP', 'COMPLETED', 'REJECTED', 'CANCELLED'$n$;
begin
  if position('''PICKED_UP''' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'operational_case_status_valid EXCHANGE anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.operational_case_transition_allowed(text,text,text)'::regprocedure);
  old_text text := $o$      ('EVALUATED', 'OFFERED'), ('OFFERED', 'ACCEPTED'),$o$;
  new_text text := $n$      ('EVALUATED', 'OFFERED'), ('OFFERED', 'ACCEPTED'),
      ('ACCEPTED', 'PICKED_UP'), ('PICKED_UP', 'COMPLETED'), ('ACCEPTED', 'CANCELLED'), ('PICKED_UP', 'CANCELLED'),$n$;
begin
  if position('''PICKED_UP''' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'operational_case_transition_allowed EXCHANGE anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.operational_case_terminal(text,text)'::regprocedure);
  old_text text := $o$when 'EXCHANGE' then upper(target_status) in ('ACCEPTED', 'REJECTED', 'CANCELLED')$o$;
  new_text text := $n$when 'EXCHANGE' then upper(target_status) in ('COMPLETED', 'REJECTED', 'CANCELLED')$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'operational_case_terminal EXCHANGE anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.report_email_payload(uuid,uuid,text,text,date,date)'::regprocedure);
  old_text text := $o$      when 'exchange' then case_table := 'exchange_cases'; done_sql := $q$status in ('ACCEPTED', 'REJECTED')$q$;
        done_at_sql := 'updated_at'; open_sql := $q$status not in ('ACCEPTED', 'REJECTED', 'CANCELLED')$q$;$o$;
  new_text text := $n$      when 'exchange' then case_table := 'exchange_cases'; done_sql := $q$status = 'COMPLETED'$q$;
        done_at_sql := 'coalesce(completed_at, updated_at)'; open_sql := $q$status not in ('COMPLETED', 'REJECTED', 'CANCELLED', 'DRAFT')$q$;$n$;
begin
  if position('coalesce(completed_at, updated_at)' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'report_email_payload exchange anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ old desk: Exchange moved out
do $patch$
declare
  target regprocedure;
  definition text;
  old_text text := $o$  if upper(btrim(coalesce(target_department, ''))) = 'DELIVERY' then
    raise exception using errcode = '42501', message = 'USE_DELIVERY_DESK';
  end if;$o$;
  new_text text := $n$  if upper(btrim(coalesce(target_department, ''))) = 'DELIVERY' then
    raise exception using errcode = '42501', message = 'USE_DELIVERY_DESK';
  end if;
  if upper(btrim(coalesce(target_department, ''))) = 'EXCHANGE' then
    raise exception using errcode = '42501', message = 'USE_EXCHANGE_DESK';
  end if;$n$;
begin
  foreach target in array array[
    'public.update_operational_case(text,uuid,bigint,text,jsonb,text,uuid)'::regprocedure,
    'public.create_operational_case(text,uuid,uuid,uuid,text,timestamp with time zone,text,uuid)'::regprocedure]
  loop
    definition := pg_get_functiondef(target);
    continue when position('USE_EXCHANGE_DESK' in definition) > 0;
    if array_length(string_to_array(definition, old_text), 1) <> 2 then
      raise exception '% USE_DELIVERY_DESK anchor not found once', target;
    end if;
    execute replace(definition, old_text, new_text);
  end loop;
end;
$patch$;

-- ------------------------------------------------------------------ Exchange Executive gets Reports
do $patch$
declare
  definition text := pg_get_functiondef('app_private.operations_executive_permissions(text)'::regprocedure);
  old_text text := $o$then array['exchange.view', 'exchange.request', 'exchange.manage']$o$;
  new_text text := $n$then array['exchange.view', 'exchange.request', 'exchange.manage', 'report.view', 'report.export']$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'operations_executive_permissions exchange anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.role_permissions (role_id, permission_id)
select role_row.id, permission_row.id
from public.roles role_row
cross join public.permissions permission_row
where role_row.role_key = 'exchange_executive' and role_row.system_role
  and permission_row.permission_key in ('report.view', 'report.export')
on conflict do nothing;
select set_config('request.jwt.claims', '', true);

-- ------------------------------------------------------------------ Delivery: the exchange car
-- An accepted exchange whose old car is still to come covers that much of the balance (like a
-- bank DO); the new car is not handed over until the old one is taken in.
do $patch$
declare
  definition text := pg_get_functiondef('app_private.delivery_payment_position(public.delivery_cases)'::regprocedure);
  edits text[][] := array[
    array[$o$  do_pending numeric := 0;$o$,
          $n$  do_pending numeric := 0;
  exchange_pending numeric := 0;$n$],
    array[$o$  do_pending := least(do_pending, balance);$o$,
          $n$  do_pending := least(do_pending, balance);
  -- The old car of an accepted exchange, not yet taken in (Exchange desk, 2026-12-18).
  exchange_pending := least(coalesce((app_private.booking_exchange_pending(booking_row.id)->>'net')::numeric, 0),
                            greatest(balance - do_pending, 0));$n$],
    array[$o$    'due_now', greatest(balance - do_pending, 0),
    'covered', balance - do_pending <= 0 or case_row.payment_override_at is not null,
    'overridden', case_row.payment_override_at is not null and balance - do_pending > 0,$o$,
          $n$    'exchange_pending', exchange_pending,
    'due_now', greatest(balance - do_pending - exchange_pending, 0),
    'covered', balance - do_pending - exchange_pending <= 0 or case_row.payment_override_at is not null,
    'overridden', case_row.payment_override_at is not null and balance - do_pending - exchange_pending > 0,$n$]];
  edit text[];
begin
  if position('Exchange desk, 2026-12-18' in definition) > 0 then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if array_length(string_to_array(definition, edit[1]), 1) <> 2 then
      raise exception 'delivery_payment_position anchor not found once: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  execute definition;
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.delivery_readiness(public.delivery_cases)'::regprocedure);
  old_text text := $o$                   when (payment->>'do_pending')::numeric > 0 then 'Bank DO covers the balance'$o$;
  new_text text := $n$                   when coalesce((payment->>'exchange_pending')::numeric, 0) > 0
                     then 'Old car (exchange) covers ₹' || to_char((payment->>'exchange_pending')::numeric, 'FM99,99,99,990')
                   when (payment->>'do_pending')::numeric > 0 then 'Bank DO covers the balance'$n$;
begin
  if position('Old car (exchange) covers' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'delivery_readiness payment anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.complete_delivery_handover(uuid,bigint,jsonb)'::regprocedure);
  old_text text := $o$  readiness := app_private.delivery_readiness(case_row);
  gate := app_private.delivery_gate_error(readiness);$o$;
  new_text text := $n$  -- The customer's old car must be taken in by the Exchange desk first (2026-12-18).
  if app_private.booking_exchange_pending(case_row.booking_id) is not null then
    raise exception using errcode = '23514', message = 'DELIVERY_NEEDS_EXCHANGE_CAR';
  end if;
  readiness := app_private.delivery_readiness(case_row);
  gate := app_private.delivery_gate_error(readiness);$n$;
begin
  if position('DELIVERY_NEEDS_EXCHANGE_CAR' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'complete_delivery_handover anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ Customer 360 card
do $patch$
declare
  definition text := pg_get_functiondef('app_private.customer_exchange_case_json(uuid,uuid)'::regprocedure);
  old_text text := $o$      'accepted_value', exchange_row.accepted_value,$o$;
  new_text text := $n$      'accepted_value', exchange_row.accepted_value,
      'case_number', exchange_row.case_number,
      'offered_value', exchange_row.offered_value,
      'offer_valid_until', exchange_row.offer_valid_until,
      'credit_amount', exchange_row.credit_amount,
      'stage', app_private.exchange_stage(exchange_row),$n$;
begin
  if position('exchange_row.case_number' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'customer_exchange_case_json anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ My Performance
create or replace function public.get_exchange_performance(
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
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  lead boolean := app_private.is_exchange_lead(organization);
  person uuid := coalesce(target_user_id, auth.uid());
  scope_branch_ids uuid[] := app_private.exchange_branch_ids(organization);
  from_date date;
  to_date date;
  result jsonb;
begin
  if person <> auth.uid() and not lead then
    raise exception using errcode = '42501', message = 'EXCHANGE_LEAD_REQUIRED';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  from_date := coalesce(target_from_date, date_trunc('month', now() at time zone target_timezone)::date);
  to_date := coalesce(target_to_date, (now() at time zone target_timezone)::date);
  if from_date > to_date or to_date - from_date > 400 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_PERIOD';
  end if;

  with events as materialized (
    select event_row.*, (event_row.created_at at time zone target_timezone)::date as day
    from public.exchange_case_events event_row
    join public.exchange_cases case_row on case_row.id = event_row.exchange_case_id
    where event_row.organization_id = organization and case_row.branch_id = any(scope_branch_ids)
      and event_row.created_at >= from_date::timestamp at time zone target_timezone
      and event_row.created_at < (to_date + 1)::timestamp at time zone target_timezone
  ), mine as materialized (
    select * from events where actor_id = person
  ), my_cases as materialized (
    select case_row.* from public.exchange_cases case_row
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(scope_branch_ids) and case_row.assigned_user_id = person
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', from_date, 'to', to_date),
    'person', jsonb_build_object('id', person, 'name', (select full_name from public.profiles where id = person)),
    'is_lead', lead,
    'kpis', jsonb_build_object(
      'open_now', (select count(*) from my_cases
                   where status in ('REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED', 'PICKED_UP')),
      'taken', (select count(*) from mine where event = 'taken'),
      'inspections', (select count(*) from mine where event = 'inspected'),
      'offers', (select count(*) from mine where event in ('offered', 'offer_revised', 'offer_revised_after_recheck')),
      'sent_for_approval', (select count(*) from mine where event = 'price_proposed' and metadata->>'approval' = 'PENDING'),
      'accepted', (select count(*) from my_cases where status in ('ACCEPTED', 'PICKED_UP', 'COMPLETED')
                     and decided_at >= from_date::timestamp at time zone target_timezone
                     and decided_at < (to_date + 1)::timestamp at time zone target_timezone),
      'declined', (select count(*) from my_cases where status = 'REJECTED'
                     and decided_at >= from_date::timestamp at time zone target_timezone
                     and decided_at < (to_date + 1)::timestamp at time zone target_timezone),
      'picked_up', (select count(*) from mine where event = 'picked_up'),
      'completed', (select count(*) from mine where event = 'completed'),
      'accepted_value', (select coalesce(sum(accepted_value), 0) from my_cases where status in ('ACCEPTED', 'PICKED_UP', 'COMPLETED')
                           and decided_at >= from_date::timestamp at time zone target_timezone
                           and decided_at < (to_date + 1)::timestamp at time zone target_timezone),
      'avg_days_request_to_offer', (select round(avg(extract(epoch from offered_at - created_at) / 86400)::numeric, 1)
                                    from my_cases where offered_at >= from_date::timestamp at time zone target_timezone
                                      and offered_at < (to_date + 1)::timestamp at time zone target_timezone),
      'avg_days_pickup_to_transfer', (select round(avg(rc_transferred_on - (picked_up_at at time zone target_timezone)::date)::numeric, 1)
                                      from my_cases where status = 'COMPLETED' and rc_transferred_on between from_date and to_date
                                        and picked_up_at is not null)),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', days.day::date,
        'inspections', (select count(*) from mine where day = days.day::date and event = 'inspected'),
        'offers', (select count(*) from mine where day = days.day::date and event in ('offered', 'offer_revised', 'offer_revised_after_recheck')),
        'picked_up', (select count(*) from mine where day = days.day::date and event = 'picked_up')) order by days.day)
      from generate_series(from_date, to_date, interval '1 day') as days(day)), '[]'::jsonb),
    'people', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('user_id', people.id, 'name', people.full_name,
        'open_now', (select count(*) from public.exchange_cases c where c.organization_id = organization
                     and c.assigned_user_id = people.id and c.deleted_at is null and c.branch_id = any(scope_branch_ids)
                     and c.status in ('REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED', 'PICKED_UP')),
        'inspections', (select count(*) from events where actor_id = people.id and event = 'inspected'),
        'offers', (select count(*) from events where actor_id = people.id and event in ('offered', 'offer_revised', 'offer_revised_after_recheck')),
        'picked_up', (select count(*) from events where actor_id = people.id and event = 'picked_up'),
        'completed', (select count(*) from events where actor_id = people.id and event = 'completed'))
        order by people.full_name)
      from public.profiles people
      where people.id in (select p from unnest(scope_branch_ids) b, lateral app_private.exchange_desk_users(organization, b) p)
    ), '[]'::jsonb) end
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_exchange_performance(date, date, uuid, text) from public, anon;
grant execute on function public.get_exchange_performance(date, date, uuid, text) to authenticated;

-- ------------------------------------------------------------------ Sales side: Exchange on a booking
-- For anyone who can see the booking or lead (its Sales Consultant, their managers) or works the
-- Exchange desk in its branch. Read-only; the desk's market value and refurbishment stay internal.
create or replace function public.get_booking_exchange(target_booking_id uuid default null, target_customer_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null or organization is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if (target_booking_id is null) = (target_customer_id is null) then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_QUERY';
  end if;
  if not app_private.has_permission(organization, 'exchange.view') then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', case_row.id, 'case_number', case_row.case_number, 'status', case_row.status, 'version', case_row.version,
      'stage', app_private.exchange_stage(case_row),
      'booking_id', case_row.booking_id, 'lead_id', case_row.lead_id,
      'booking_number', (select booking_number from public.bookings where id = case_row.booking_id),
      'vehicle', app_private.exchange_vehicle_label(case_row),
      'registration', (select registration from public.customer_vehicles where id = case_row.vehicle_id),
      'expected_value', case_row.customer_expected_value,
      'offered_value', case when case_row.status in ('OFFERED', 'ACCEPTED', 'PICKED_UP', 'COMPLETED', 'REJECTED') then case_row.offered_value end,
      'offer_valid_until', case_row.offer_valid_until,
      'agreed_value', case_row.accepted_value,
      'inspection_at', case_row.inspection_at,
      'picked_up_at', case_row.picked_up_at, 'credit_amount', case_row.credit_amount,
      'loan_payoff_amount', case_row.loan_payoff_amount, 'shortfall_amount', case_row.shortfall_amount,
      'rc_transferred_on', case_row.rc_transferred_on,
      'assigned_user_name', (select full_name from public.profiles where id = case_row.assigned_user_id),
      'can_answer', case_row.status = 'OFFERED' and app_private.has_permission(organization, 'exchange.request'),
      'close_reason', coalesce(case_row.rejection_reason, case_row.close_reason), 'updated_at', case_row.updated_at)
      order by case_row.created_at desc)
    from public.exchange_cases case_row
    where case_row.organization_id = organization and case_row.deleted_at is null
      and (target_booking_id is null or case_row.booking_id = target_booking_id
           or (case_row.booking_id is null and case_row.lead_id = (select lead_id from public.bookings where id = target_booking_id)))
      and (target_customer_id is null or case_row.customer_id = target_customer_id)
      and (app_private.can_see_exchange_through_sales(case_row)
           or (app_private.has_permission(organization, 'exchange.manage')
               and app_private.can_access_branch(organization, case_row.branch_id)))
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_booking_exchange(uuid, uuid) from public, anon;
grant execute on function public.get_booking_exchange(uuid, uuid) to authenticated;

-- The open or agreed exchange of a lead: what a new quotation pre-fills as its exchange value.
create or replace function public.get_lead_exchange_value(target_lead_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  lead_row public.leads%rowtype;
begin
  if auth.uid() is null or organization is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  select * into lead_row from public.leads where id = target_lead_id and organization_id = organization and deleted_at is null;
  if not found or not app_private.can_access_record(organization, lead_row.branch_id, lead_row.team_id, lead_row.assigned_user_id) then
    return null;
  end if;
  return (
    select jsonb_build_object('case_id', case_row.id, 'case_number', case_row.case_number, 'status', case_row.status,
      'value', coalesce(case_row.accepted_value, case_row.offered_value),
      'agreed', case_row.status in ('ACCEPTED', 'PICKED_UP', 'COMPLETED'),
      'offer_valid_until', case_row.offer_valid_until, 'vehicle', app_private.exchange_vehicle_label(case_row))
    from public.exchange_cases case_row
    where case_row.organization_id = organization and case_row.lead_id = target_lead_id and case_row.deleted_at is null
      and case_row.status in ('OFFERED', 'ACCEPTED', 'PICKED_UP', 'COMPLETED')
    order by case_row.updated_at desc limit 1);
end;
$$;
revoke all on function public.get_lead_exchange_value(uuid) from public, anon;
grant execute on function public.get_lead_exchange_value(uuid) to authenticated;

-- ------------------------------------------------------------------ reports
--   EXCHANGE_REGISTER    every request in the period with its prices and outcome
--   EXCHANGE_PENDING     open cases: stage, who has it, what is next
--   EXCHANGE_OFFERS      offers made in the period: expected, proposed, offered, agreed, gap
--   EXCHANGE_TRANSFERS   cars taken in: papers still missing, RC transfer filed / done
--   EXCHANGE_PAYOFFS     loans paid off for customers, credit and shortfall
--   EXCHANGE_APPROVALS   prices sent for approval and the decision (Exchange Manager only)
do $patch$
declare
  definition text;
begin
  select pg_get_constraintdef(oid) into definition from pg_constraint
  where conrelid = 'public.report_exports'::regclass and conname = 'report_exports_report_key_check';
  if position('EXCHANGE_REGISTER' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, $o$'DELIVERY_FEEDBACK'::text$o$), 1) <> 2 then
    raise exception 'report_exports_report_key_check anchor not found once';
  end if;
  definition := replace(definition, $o$'DELIVERY_FEEDBACK'::text$o$,
    $n$'DELIVERY_FEEDBACK'::text, 'EXCHANGE_REGISTER'::text, 'EXCHANGE_PENDING'::text, 'EXCHANGE_OFFERS'::text, 'EXCHANGE_TRANSFERS'::text, 'EXCHANGE_PAYOFFS'::text, 'EXCHANGE_APPROVALS'::text$n$);
  alter table public.report_exports drop constraint report_exports_report_key_check;
  execute 'alter table public.report_exports add constraint report_exports_report_key_check ' || definition;
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.admin_report_permission(text)'::regprocedure);
  old_text text := $o$    when 'DELIVERY_FEEDBACK' then array['delivery.view']$o$;
  new_text text := $n$    when 'DELIVERY_FEEDBACK' then array['delivery.view']
    when 'EXCHANGE_REGISTER' then array['exchange.manage']
    when 'EXCHANGE_PENDING' then array['exchange.manage']
    when 'EXCHANGE_OFFERS' then array['exchange.manage']
    when 'EXCHANGE_TRANSFERS' then array['exchange.manage']
    when 'EXCHANGE_PAYOFFS' then array['exchange.manage']
    when 'EXCHANGE_APPROVALS' then array['exchange.manage']$n$;
begin
  if position('EXCHANGE_REGISTER' in definition) > 0 then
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
    array[$o$      'DELIVERY_FEEDBACK') then$o$,
          $n$      'DELIVERY_FEEDBACK',
      'EXCHANGE_REGISTER', 'EXCHANGE_PENDING', 'EXCHANGE_OFFERS', 'EXCHANGE_TRANSFERS', 'EXCHANGE_PAYOFFS',
      'EXCHANGE_APPROVALS') then$n$],
    array[$o$ and normalized_key not like 'DELIVERY\_%' then$o$,
          $n$ and normalized_key not like 'DELIVERY\_%' and normalized_key not like 'EXCHANGE\_%' then$n$],
    array[$o$  if normalized_key = 'DELIVERY_OVERRIDES' and not app_private.is_delivery_lead(current_organization_id) then$o$,
          $n$  if normalized_key = 'EXCHANGE_APPROVALS' and not app_private.is_exchange_lead(current_organization_id) then
    raise exception using errcode = '42501', message = 'REPORT_EXPORT_PERMISSION_REQUIRED';
  end if;
  if normalized_key = 'DELIVERY_OVERRIDES' and not app_private.is_delivery_lead(current_organization_id) then$n$]];
  edit text[];
begin
  if position('EXCHANGE_APPROVALS' in definition) > 0 then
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

create or replace function app_private.exchange_report_rows(export_row public.report_exports)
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
  result jsonb;
begin
  case export_row.report_key
  when 'EXCHANGE_REGISTER' then
    select coalesce(jsonb_agg(item order by item ->> 'requested_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', case_row.case_number, 'branch', branch_row.name,
        'requested_on', (case_row.created_at at time zone 'Asia/Kolkata')::date,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'booking', (select booking_number from public.bookings where id = case_row.booking_id),
        'old_car', app_private.exchange_vehicle_label(case_row), 'registration', vehicle_row.registration,
        'km', case_row.odometer_km, 'condition', initcap(lower(case_row.condition_grade)),
        'expected', case_row.customer_expected_value, 'proposed', case_row.proposed_value,
        'offered', case_row.offered_value, 'agreed', case_row.accepted_value,
        'stage', app_private.exchange_stage(case_row),
        'credit', case_row.credit_amount, 'loan_payoff', case_row.loan_payoff_amount,
        'picked_up_on', (case_row.picked_up_at at time zone 'Asia/Kolkata')::date,
        'rc_transferred_on', case_row.rc_transferred_on,
        'requested_by', (select full_name from public.profiles where id = case_row.requested_by),
        'handled_by', (select full_name from public.profiles where id = case_row.assigned_user_id),
        'closed_reason', coalesce(case_row.rejection_reason, case_row.close_reason)) as item
      from public.exchange_cases case_row
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.customer_vehicles vehicle_row on vehicle_row.id = case_row.vehicle_id
      where case_row.organization_id = organization and case_row.deleted_at is null and case_row.status <> 'DRAFT'
        and case_row.branch_id = any(scope_branch_ids)
        and (case_row.created_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  when 'EXCHANGE_PENDING' then
    select coalesce(jsonb_agg(item order by item ->> 'requested_on'), '[]'::jsonb) into result from (
      select jsonb_build_object('case', case_row.case_number, 'branch', branch_row.name,
        'requested_on', (case_row.created_at at time zone 'Asia/Kolkata')::date,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'old_car', app_private.exchange_vehicle_label(case_row),
        'stage', app_private.exchange_stage(case_row),
        'inspection', to_char(case_row.inspection_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI'),
        'offered', case_row.offered_value, 'offer_valid_until', case_row.offer_valid_until,
        'agreed', case_row.accepted_value,
        'papers_missing', array_to_string(app_private.exchange_papers_missing(case_row,
                            case when case_row.status = 'PICKED_UP' then 'TRANSFER' else 'PICKUP' end), ', '),
        'needs_action', app_private.exchange_case_attention(case_row, 'Asia/Kolkata'),
        'assigned_to', (select full_name from public.profiles where id = case_row.assigned_user_id),
        'requested_by', (select full_name from public.profiles where id = case_row.requested_by)) as item
      from public.exchange_cases case_row
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids)
        and case_row.status in ('REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED', 'PICKED_UP')
      limit 10000) rows;
  when 'EXCHANGE_OFFERS' then
    select coalesce(jsonb_agg(item order by item ->> 'offered_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', case_row.case_number, 'branch', branch_row.name,
        'offered_on', (case_row.offered_at at time zone 'Asia/Kolkata')::date,
        'customer', customer_row.full_name, 'old_car', app_private.exchange_vehicle_label(case_row),
        'expected', case_row.customer_expected_value, 'proposed', case_row.proposed_value,
        'offered', case_row.offered_value, 'agreed', case_row.accepted_value,
        'gap_pct', case when case_row.customer_expected_value > 0 and case_row.offered_value is not null
                        then round(100.0 * (case_row.customer_expected_value - case_row.offered_value) / case_row.customer_expected_value, 1) end,
        'times_offered', case_row.offer_count,
        'outcome', case when case_row.status in ('ACCEPTED', 'PICKED_UP', 'COMPLETED') then 'Accepted'
                        when case_row.status = 'REJECTED' then 'Declined'
                        when case_row.status = 'OFFERED' and case_row.offer_valid_until < (now() at time zone 'Asia/Kolkata')::date then 'Expired'
                        when case_row.status = 'OFFERED' then 'Waiting'
                        else initcap(lower(case_row.status)) end,
        'declined_because', case_row.rejection_reason,
        'handled_by', (select full_name from public.profiles where id = case_row.assigned_user_id)) as item
      from public.exchange_cases case_row
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids) and case_row.offered_at is not null
        and (case_row.offered_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  when 'EXCHANGE_TRANSFERS' then
    select coalesce(jsonb_agg(item order by item ->> 'picked_up_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', case_row.case_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'old_car', app_private.exchange_vehicle_label(case_row),
        'registration', vehicle_row.registration,
        'picked_up_on', (case_row.picked_up_at at time zone 'Asia/Kolkata')::date,
        'papers_missing', array_to_string(app_private.exchange_papers_missing(case_row, 'TRANSFER'), ', '),
        'filed_on', case_row.rc_transfer_submitted_on, 'rto_office', case_row.rc_transfer_office,
        'transferred_on', case_row.rc_transferred_on,
        'days_since_pickup', coalesce(case_row.rc_transferred_on, (now() at time zone 'Asia/Kolkata')::date)
                             - (case_row.picked_up_at at time zone 'Asia/Kolkata')::date,
        'handled_by', (select full_name from public.profiles where id = case_row.assigned_user_id)) as item
      from public.exchange_cases case_row
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.customer_vehicles vehicle_row on vehicle_row.id = case_row.vehicle_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids) and case_row.picked_up_at is not null
        and (case_row.status = 'PICKED_UP'
             or (case_row.picked_up_at at time zone 'Asia/Kolkata')::date between from_date and to_date)
      limit 10000) rows;
  when 'EXCHANGE_PAYOFFS' then
    select coalesce(jsonb_agg(item order by item ->> 'picked_up_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', case_row.case_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'old_car', app_private.exchange_vehicle_label(case_row),
        'booking', (select booking_number from public.bookings where id = case_row.booking_id),
        'picked_up_on', (case_row.picked_up_at at time zone 'Asia/Kolkata')::date,
        'agreed', case_row.accepted_value, 'bank', case_row.loan_payoff_bank,
        'loan_paid_off', case_row.loan_payoff_amount, 'paid_on', case_row.loan_payoff_at,
        'credited_to_booking', case_row.credit_amount, 'customer_owes', case_row.shortfall_amount,
        'bank_noc', case when exists (select 1 from public.exchange_paper_items paper where paper.exchange_case_id = case_row.id
                                        and paper.code = 'BANK_NOC' and paper.received) then 'Received' else 'Pending' end) as item
      from public.exchange_cases case_row
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids) and coalesce(case_row.loan_payoff_amount, 0) > 0
        and (case_row.picked_up_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  when 'EXCHANGE_APPROVALS' then
    if not app_private.exchange_user_is_lead(organization, export_row.requested_by) then
      return '[]'::jsonb;
    end if;
    select coalesce(jsonb_agg(item order by item ->> 'asked_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', case_row.case_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'old_car', app_private.exchange_vehicle_label(case_row),
        'asked_on', (event_row.created_at at time zone 'Asia/Kolkata')::date,
        'asked_by', (select full_name from public.profiles where id = event_row.actor_id),
        'price_asked', (event_row.metadata->>'proposed_value')::numeric,
        'market_value', (event_row.metadata->>'market_value')::numeric,
        'decision', case case_row.offer_approval when 'APPROVED' then 'Approved' when 'RETURNED' then 'Sent back'
                                                 when 'PENDING' then 'Waiting' else '' end,
        'decided_by', (select full_name from public.profiles where id = case_row.approved_by),
        'approved_price', case when case_row.offer_approval = 'APPROVED' then case_row.proposed_value end,
        'note', case_row.approval_note) as item
      from public.exchange_case_events event_row
      join public.exchange_cases case_row on case_row.id = event_row.exchange_case_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids)
        and event_row.event = 'price_proposed' and event_row.metadata->>'approval' = 'PENDING'
        and (event_row.created_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  else
    result := '[]'::jsonb;
  end case;
  return result;
end;
$$;
revoke all on function app_private.exchange_report_rows(public.report_exports) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_report_export_payload(uuid)'::regprocedure);
  old_text text := $o$  elsif export_row.report_key like 'DELIVERY\_%' then$o$;
  new_text text := $n$  elsif export_row.report_key like 'EXCHANGE\_%' then
    result := app_private.exchange_report_rows(export_row);
  elsif export_row.report_key like 'DELIVERY\_%' then$n$;
begin
  if position('exchange_report_rows' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_report_export_payload anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ files: Sales on their own exchange
-- The consultant who asked (or whose lead or booking it is) can attach the RC and photos too.
do $patch$
declare
  definition text := pg_get_functiondef('public.authorize_object_action(uuid,uuid,text,uuid,text)'::regprocedure);
  old_text text := $o$    when 'exchange_case' then exists (
      select 1 from public.exchange_cases resource_row
      where resource_row.id = target_resource_id
        and resource_row.organization_id = target_organization_id
        and (target_branch_id is null or resource_row.branch_id = target_branch_id)
        and app_private.can_access_record(resource_row.organization_id, resource_row.branch_id, null, resource_row.assigned_user_id)
    )$o$;
  new_text text := $n$    when 'exchange_case' then exists (
      select 1 from public.exchange_cases resource_row
      where resource_row.id = target_resource_id
        and resource_row.organization_id = target_organization_id
        and (target_branch_id is null or resource_row.branch_id = target_branch_id)
        and (app_private.can_access_record(resource_row.organization_id, resource_row.branch_id, null, resource_row.assigned_user_id)
          -- The Sales side of the exchange (Exchange plan 2026-12-18).
          or (app_private.has_permission(resource_row.organization_id, 'exchange.request')
              and app_private.can_see_exchange_through_sales(resource_row)))
    )$n$;
begin
  if position('Exchange plan 2026-12-18' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'authorize_object_action exchange_case anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
