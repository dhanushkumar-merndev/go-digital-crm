-- Delivery desk: My Performance, reports, the Sales card, and the places outside the desk that
-- knew the old delivery statuses (owner plan 2026-12-16). Shared functions are patched from their
-- live definition; each anchor must match exactly once, and a patch already applied is skipped.
--
--   * the old operations desk refuses Delivery (USE_DELIVERY_DESK): cases open from the booking and
--     are worked on the Delivery desk,
--   * status helpers learn WAITING / PREPARING / READY / DELIVERED / CANCELLED,
--   * the Delivery Executive gets Reports,
--   * reports: register, pending with blockers, delayed against the promised date, bay use,
--     payment overrides (Delivery Manager only), feedback.

-- ------------------------------------------------------------------ shared status helpers
do $patch$
declare
  definition text := pg_get_functiondef('app_private.operational_case_status_valid(text,text)'::regprocedure);
  old_text text := $o$'PLANNING', 'CHECKLIST_PENDING', 'READY', 'SCHEDULED', 'DELIVERED', 'CANCELLED'$o$;
  new_text text := $n$'WAITING', 'PREPARING', 'READY', 'DELIVERED', 'CANCELLED'$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'operational_case_status_valid DELIVERY anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.operational_case_transition_allowed(text,text,text)'::regprocedure);
  old_text text := $o$      ('PLANNING', 'CHECKLIST_PENDING'), ('CHECKLIST_PENDING', 'READY'),
      ('READY', 'SCHEDULED'), ('SCHEDULED', 'DELIVERED'),
      ('PLANNING', 'CANCELLED'), ('CHECKLIST_PENDING', 'CANCELLED'),
      ('READY', 'CANCELLED'), ('SCHEDULED', 'CANCELLED')$o$;
  new_text text := $n$      ('WAITING', 'PREPARING'), ('PREPARING', 'READY'), ('READY', 'DELIVERED'),
      ('WAITING', 'CANCELLED'), ('PREPARING', 'CANCELLED'), ('READY', 'CANCELLED')$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'operational_case_transition_allowed DELIVERY anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ old desk: Delivery moved out
do $patch$
declare
  target regprocedure;
  definition text;
  old_text text := $o$  if upper(btrim(coalesce(target_department, ''))) = 'RTO' then
    raise exception using errcode = '42501', message = 'USE_RTO_DESK';
  end if;$o$;
  new_text text := $n$  if upper(btrim(coalesce(target_department, ''))) = 'RTO' then
    raise exception using errcode = '42501', message = 'USE_RTO_DESK';
  end if;
  if upper(btrim(coalesce(target_department, ''))) = 'DELIVERY' then
    raise exception using errcode = '42501', message = 'USE_DELIVERY_DESK';
  end if;$n$;
begin
  foreach target in array array[
    'public.update_operational_case(text,uuid,bigint,text,jsonb,text,uuid)'::regprocedure,
    'public.create_operational_case(text,uuid,uuid,uuid,text,timestamp with time zone,text,uuid)'::regprocedure]
  loop
    definition := pg_get_functiondef(target);
    continue when position('USE_DELIVERY_DESK' in definition) > 0;
    if array_length(string_to_array(definition, old_text), 1) <> 2 then
      raise exception '% USE_RTO_DESK anchor not found once', target;
    end if;
    execute replace(definition, old_text, new_text);
  end loop;
end;
$patch$;

-- ------------------------------------------------------------------ Delivery Executive gets Reports
do $patch$
declare
  definition text := pg_get_functiondef('app_private.operations_executive_permissions(text)'::regprocedure);
  old_text text := $o$when 'delivery_executive' then array['delivery.view', 'delivery.manage']$o$;
  new_text text := $n$when 'delivery_executive' then array['delivery.view', 'delivery.manage', 'report.view', 'report.export']$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'operations_executive_permissions delivery anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.role_permissions (role_id, permission_id)
select role_row.id, permission_row.id
from public.roles role_row
cross join public.permissions permission_row
where role_row.role_key = 'delivery_executive' and role_row.system_role
  and permission_row.permission_key in ('report.view', 'report.export')
on conflict do nothing;
select set_config('request.jwt.claims', '', true);

-- ------------------------------------------------------------------ My Performance
create or replace function public.get_delivery_performance(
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
  organization uuid := app_private.delivery_actor_org('delivery.view');
  lead boolean := app_private.is_delivery_lead(organization);
  person uuid := coalesce(target_user_id, auth.uid());
  scope_branch_ids uuid[] := app_private.delivery_branch_ids(organization);
  from_date date;
  to_date date;
  result jsonb;
begin
  if person <> auth.uid() and not lead then
    raise exception using errcode = '42501', message = 'DELIVERY_LEAD_REQUIRED';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  from_date := coalesce(target_from_date, date_trunc('month', now() at time zone target_timezone)::date);
  to_date := coalesce(target_to_date, (now() at time zone target_timezone)::date);
  if from_date > to_date or to_date - from_date > 400 then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_PERIOD';
  end if;

  with events as materialized (
    select event_row.*, (event_row.created_at at time zone target_timezone)::date as day
    from public.delivery_case_events event_row
    join public.delivery_cases case_row on case_row.id = event_row.delivery_case_id
    where event_row.organization_id = organization and case_row.branch_id = any(scope_branch_ids)
      and event_row.created_at >= from_date::timestamp at time zone target_timezone
      and event_row.created_at < (to_date + 1)::timestamp at time zone target_timezone
  ), mine as materialized (
    select * from events where actor_id = person
  ), my_delivered as materialized (
    select case_row.*, booking_row.created_at as booked_at
    from public.delivery_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    where case_row.organization_id = organization and case_row.delivered_by = person
      and case_row.status = 'DELIVERED' and case_row.branch_id = any(scope_branch_ids)
      and case_row.delivered_at >= from_date::timestamp at time zone target_timezone
      and case_row.delivered_at < (to_date + 1)::timestamp at time zone target_timezone
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', from_date, 'to', to_date),
    'person', jsonb_build_object('id', person, 'name', (select full_name from public.profiles where id = person)),
    'is_lead', lead,
    'kpis', jsonb_build_object(
      'open_now', (select count(*) from public.delivery_cases c where c.organization_id = organization
                   and c.assigned_user_id = person and c.deleted_at is null and c.branch_id = any(scope_branch_ids)
                   and c.status in ('WAITING', 'PREPARING', 'READY')),
      'taken', (select count(*) from mine where event = 'taken'),
      'pdi_passed', (select count(*) from mine where event = 'pdi_passed'),
      'ready', (select count(*) from mine where event = 'ready'),
      'slots_booked', (select count(*) from mine where event = 'slot_booked'),
      'reschedules', (select count(*) from mine where event = 'slot_moved'),
      'delivered', (select count(*) from my_delivered),
      'on_time_pct', (select case when count(*) filter (where promised_date is not null) = 0 then null
                                  else round(100.0 * count(*) filter (where promised_date is not null
                                         and (delivered_at at time zone target_timezone)::date <= promised_date)
                                       / count(*) filter (where promised_date is not null)) end from my_delivered),
      'avg_days_booking_to_delivered', (select round(avg(extract(epoch from delivered_at - booked_at) / 86400)::numeric, 1)
                                        from my_delivered),
      'avg_days_ready_to_delivered', (select round(avg(extract(epoch from delivered_at - ready_at) / 86400)::numeric, 1)
                                      from my_delivered where ready_at is not null and ready_at <= delivered_at),
      'pdi_defects', (select count(*) from public.pdi_checklist_items point
                      join public.pdi_inspections inspection on inspection.id = point.inspection_id
                      where inspection.organization_id = organization and inspection.completed_by = person
                        and point.status = 'RECTIFIED'
                        and inspection.completed_at >= from_date::timestamp at time zone target_timezone
                        and inspection.completed_at < (to_date + 1)::timestamp at time zone target_timezone),
      'feedback_average', (select round(avg(feedback.rating)::numeric, 1) from public.feedback_requests feedback
                           where feedback.status = 'COMPLETED' and feedback.delivery_case_id in (select id from my_delivered)),
      'feedback_count', (select count(*) from public.feedback_requests feedback
                         where feedback.status = 'COMPLETED' and feedback.delivery_case_id in (select id from my_delivered))),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', days.day::date,
        'ready', (select count(*) from mine where day = days.day::date and event = 'ready'),
        'delivered', (select count(*) from my_delivered where (delivered_at at time zone target_timezone)::date = days.day::date),
        'pdi', (select count(*) from mine where day = days.day::date and event = 'pdi_passed')) order by days.day)
      from generate_series(from_date, to_date, interval '1 day') as days(day)), '[]'::jsonb),
    'people', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('user_id', people.id, 'name', people.full_name,
        'open_now', (select count(*) from public.delivery_cases c where c.organization_id = organization
                     and c.assigned_user_id = people.id and c.deleted_at is null and c.branch_id = any(scope_branch_ids)
                     and c.status in ('WAITING', 'PREPARING', 'READY')),
        'pdi_passed', (select count(*) from events where actor_id = people.id and event = 'pdi_passed'),
        'ready', (select count(*) from events where actor_id = people.id and event = 'ready'),
        'delivered', (select count(*) from events where actor_id = people.id and event = 'delivered'),
        'reschedules', (select count(*) from events where actor_id = people.id and event = 'slot_moved'))
        order by people.full_name)
      from public.profiles people
      where people.id in (select p from unnest(scope_branch_ids) b, lateral app_private.delivery_desk_users(organization, b) p)
    ), '[]'::jsonb) end
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_delivery_performance(date, date, uuid, text) from public, anon;
grant execute on function public.get_delivery_performance(date, date, uuid, text) to authenticated;

-- ------------------------------------------------------------------ Sales side: Delivery on a booking
-- For anyone who can see the booking (its Sales Consultant, their managers) or works Delivery in its
-- branch. Read-only; the payment override reason is never included.
create or replace function public.get_booking_delivery(target_booking_id uuid default null, target_customer_id uuid default null)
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
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY_QUERY';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', case_row.id, 'branch_id', case_row.branch_id, 'case_number', 'DLV-' || booking_row.booking_number,
      'booking_id', booking_row.id, 'booking_number', booking_row.booking_number,
      'status', case_row.status, 'promised_date', case_row.promised_date,
      'assigned_user_name', (select full_name from public.profiles where id = case_row.assigned_user_id),
      'readiness', case when case_row.status in ('WAITING', 'PREPARING', 'READY') then
        (select jsonb_build_object('ready', r->'ready',
           'lines', (select jsonb_agg(jsonb_build_object('key', line->>'key', 'ok', line->'ok', 'label', line->>'label',
                                                         'detail', line->>'detail', 'department', line->>'department'))
                     from jsonb_array_elements(r->'lines') line))
         from (select app_private.delivery_readiness(case_row) as r) readiness_row) end,
      'slot', (select jsonb_build_object('starts_at', slot.starts_at, 'bay_name', bay.name,
                 'customer_informed', slot.customer_informed_at is not null)
               from public.delivery_slots slot join public.delivery_bays bay on bay.id = slot.bay_id
               where slot.delivery_case_id = case_row.id and slot.status = 'BOOKED'),
      'delivered_at', case_row.delivered_at, 'gate_pass_number', case_row.gate_pass_number,
      'close_reason', case_row.close_reason, 'updated_at', case_row.updated_at)
      order by case_row.created_at desc)
    from public.delivery_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id and booking_row.deleted_at is null
    where case_row.organization_id = organization and case_row.deleted_at is null
      and (target_booking_id is null or case_row.booking_id = target_booking_id)
      and (target_customer_id is null or case_row.customer_id = target_customer_id)
      and (
        (app_private.has_permission(organization, 'booking.view')
         and app_private.can_access_record(organization, booking_row.branch_id, booking_row.team_id, booking_row.assigned_user_id))
        or (app_private.has_permission(organization, 'delivery.view')
            and app_private.can_access_branch(organization, case_row.branch_id)))
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_booking_delivery(uuid, uuid) from public, anon;
grant execute on function public.get_booking_delivery(uuid, uuid) to authenticated;

-- ------------------------------------------------------------------ reports
--   DELIVERY_REGISTER    every car delivered in the period: gate pass, slot, odometer, keys, documents
--   DELIVERY_PENDING     open deliveries with promised date, slot and what still blocks them
--   DELIVERY_DELAYED     delivered after the promised date, or open and past it
--   DELIVERY_BAYS        each bay's booked and used slots in the period
--   DELIVERY_OVERRIDES   payment overrides (Delivery Manager only)
--   DELIVERY_FEEDBACK    delivered cars and the customer's rating
alter table public.report_exports drop constraint if exists report_exports_report_key_check;
alter table public.report_exports add constraint report_exports_report_key_check check (report_key in (
  'LEADS', 'CALLS', 'APPOINTMENTS', 'SALES', 'INVENTORY', 'MARKETING', 'USER_ACTIVITY',
  'USER_DISTRIBUTION', 'LOGIN_SECURITY', 'BRANCH_USAGE', 'ASSIGNMENT_HEALTH', 'MODULE_USAGE',
  'INTEGRATION_HEALTH', 'INTEGRATION_ERRORS', 'AI_USAGE', 'AUDIT_EXPORT',
  'INVENTORY_STOCK_REGISTER', 'INVENTORY_AGEING', 'INVENTORY_REQUESTS', 'INVENTORY_REPLACEMENTS',
  'INVENTORY_TRANSFERS', 'INVENTORY_FLEET', 'INVENTORY_ACCESSORIES', 'INVENTORY_TEAM',
  'FINANCE_CASE_REGISTER', 'FINANCE_LENDERS', 'FINANCE_DISBURSEMENTS', 'FINANCE_PENDING_DOCUMENTS',
  'FINANCE_TEAM', 'FINANCE_PAYOUT',
  'INSURANCE_REGISTER', 'INSURANCE_INSURERS', 'INSURANCE_POLICIES', 'INSURANCE_PENDING_DELIVERY',
  'INSURANCE_RENEWALS', 'INSURANCE_TEAM', 'INSURANCE_PAYOUT',
  'RTO_REGISTER', 'RTO_PENDING', 'RTO_FEES', 'RTO_PLATES_RC', 'RTO_TEMPORARY', 'RTO_TEAM',
  'RTO_COLLECTED_VS_PAID',
  'DELIVERY_REGISTER', 'DELIVERY_PENDING', 'DELIVERY_DELAYED', 'DELIVERY_BAYS', 'DELIVERY_OVERRIDES',
  'DELIVERY_FEEDBACK'));

do $patch$
declare
  definition text := pg_get_functiondef('app_private.admin_report_permission(text)'::regprocedure);
  old_text text := $o$    when 'RTO_COLLECTED_VS_PAID' then array['rto.view']$o$;
  new_text text := $n$    when 'RTO_COLLECTED_VS_PAID' then array['rto.view']
    when 'DELIVERY_REGISTER' then array['delivery.view']
    when 'DELIVERY_PENDING' then array['delivery.view']
    when 'DELIVERY_DELAYED' then array['delivery.view']
    when 'DELIVERY_BAYS' then array['delivery.view']
    when 'DELIVERY_OVERRIDES' then array['delivery.view']
    when 'DELIVERY_FEEDBACK' then array['delivery.view']$n$;
begin
  if position('DELIVERY_REGISTER' in definition) > 0 then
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
    array[$o$      'RTO_COLLECTED_VS_PAID') then$o$,
          $n$      'RTO_COLLECTED_VS_PAID',
      'DELIVERY_REGISTER', 'DELIVERY_PENDING', 'DELIVERY_DELAYED', 'DELIVERY_BAYS', 'DELIVERY_OVERRIDES',
      'DELIVERY_FEEDBACK') then$n$],
    array[$o$ and normalized_key not like 'RTO\_%' then$o$,
          $n$ and normalized_key not like 'RTO\_%' and normalized_key not like 'DELIVERY\_%' then$n$],
    array[$o$  if normalized_key = 'RTO_COLLECTED_VS_PAID' and not app_private.is_rto_lead(current_organization_id) then$o$,
          $n$  if normalized_key = 'DELIVERY_OVERRIDES' and not app_private.is_delivery_lead(current_organization_id) then
    raise exception using errcode = '42501', message = 'REPORT_EXPORT_PERMISSION_REQUIRED';
  end if;
  if normalized_key = 'RTO_COLLECTED_VS_PAID' and not app_private.is_rto_lead(current_organization_id) then$n$]];
  edit text[];
begin
  if position('DELIVERY_OVERRIDES' in definition) > 0 then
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

create or replace function app_private.delivery_report_rows(export_row public.report_exports)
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
  today date := (now() at time zone 'Asia/Kolkata')::date;
  result jsonb;
begin
  case export_row.report_key
  when 'DELIVERY_REGISTER' then
    select coalesce(jsonb_agg(item order by item ->> 'delivered_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'DLV-' || booking_row.booking_number, 'booking', booking_row.booking_number,
        'branch', branch_row.name, 'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'vehicle', app_private.delivery_vehicle_label(booking_row.variant_id), 'colour', booking_row.color,
        'chassis', app_private.insurance_booking_car(booking_row.id)->>'chassis_number',
        'registration', (select coalesce(r.registration_number, r.tr_number) from public.rto_cases r
                         where r.booking_id = booking_row.id and r.deleted_at is null limit 1),
        'promised', case_row.promised_date,
        'delivered_on', (case_row.delivered_at at time zone 'Asia/Kolkata')::date,
        'delivered_at', to_char(case_row.delivered_at at time zone 'Asia/Kolkata', 'HH24:MI'),
        'on_time', case when case_row.promised_date is null then null
                        when (case_row.delivered_at at time zone 'Asia/Kolkata')::date <= case_row.promised_date then 'Yes' else 'No' end,
        'gate_pass', case_row.gate_pass_number, 'odometer_km', case_row.odometer_km,
        'fuel', initcap(replace(lower(case_row.fuel_level), '_', ' ')), 'keys', case_row.keys_handed,
        'documents_handed', cardinality(case_row.handed_documents), 'photos', cardinality(case_row.photo_file_ids),
        'received_by', coalesce(case_row.received_by_name, customer_row.full_name),
        'delivered_by', (select full_name from public.profiles where id = case_row.delivered_by),
        'consultant', (select full_name from public.profiles where id = booking_row.assigned_user_id),
        'first_service_due', case_row.first_service_due) as item
      from public.delivery_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids) and case_row.status = 'DELIVERED'
        and (case_row.delivered_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  when 'DELIVERY_PENDING' then
    select coalesce(jsonb_agg(item order by item ->> 'promised' nulls last), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'DLV-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'vehicle', app_private.delivery_vehicle_label(booking_row.variant_id),
        'stage', initcap(lower(case_row.status)), 'promised', case_row.promised_date,
        'slot', (select to_char(slot.starts_at at time zone 'Asia/Kolkata', 'DD Mon HH24:MI') || ' · ' || bay.name
                 from public.delivery_slots slot join public.delivery_bays bay on bay.id = slot.bay_id
                 where slot.delivery_case_id = case_row.id and slot.status = 'BOOKED'),
        'waiting_on', (select string_agg(line->>'label' || ' (' || (line->>'detail') || ')', '; ')
                       from jsonb_array_elements(readiness_row.readiness->'lines') line where not (line->>'ok')::boolean),
        'assigned_to', (select full_name from public.profiles where id = case_row.assigned_user_id),
        'consultant', (select full_name from public.profiles where id = booking_row.assigned_user_id)) as item
      from public.delivery_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      cross join lateral (select app_private.delivery_readiness(case_row) as readiness) readiness_row
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids) and case_row.status in ('WAITING', 'PREPARING', 'READY')
      limit 10000) rows;
  when 'DELIVERY_DELAYED' then
    select coalesce(jsonb_agg(item order by (item ->> 'days_late')::int desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'DLV-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'vehicle', app_private.delivery_vehicle_label(booking_row.variant_id),
        'promised', case_row.promised_date,
        'delivered_on', (case_row.delivered_at at time zone 'Asia/Kolkata')::date,
        'days_late', coalesce((case_row.delivered_at at time zone 'Asia/Kolkata')::date, today) - case_row.promised_date,
        'stage', initcap(lower(case_row.status)),
        'reschedules', case_row.reschedule_count,
        'assigned_to', (select full_name from public.profiles where id = case_row.assigned_user_id)) as item
      from public.delivery_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids) and case_row.promised_date is not null
        and case_row.promised_date between from_date and to_date
        and ((case_row.status = 'DELIVERED' and (case_row.delivered_at at time zone 'Asia/Kolkata')::date > case_row.promised_date)
             or (case_row.status in ('WAITING', 'PREPARING', 'READY') and case_row.promised_date < today))
      limit 10000) rows;
  when 'DELIVERY_BAYS' then
    select coalesce(jsonb_agg(item order by item ->> 'branch', item ->> 'bay'), '[]'::jsonb) into result from (
      select jsonb_build_object('branch', branch_row.name, 'bay', bay.name, 'active', case when bay.active then 'Yes' else 'No' end,
        'booked', count(slot.id) filter (where slot.status = 'BOOKED'),
        'delivered', count(slot.id) filter (where slot.status = 'USED'),
        'moved', count(slot.id) filter (where slot.status = 'MOVED'),
        'cancelled', count(slot.id) filter (where slot.status = 'CANCELLED'),
        'hours_used', round(coalesce(sum(extract(epoch from slot.ends_at - slot.starts_at) / 3600)
                                       filter (where slot.status = 'USED'), 0)::numeric, 1)) as item
      from public.delivery_bays bay
      join public.branches branch_row on branch_row.id = bay.branch_id
      left join public.delivery_slots slot on slot.bay_id = bay.id
        and (slot.starts_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      where bay.organization_id = organization and bay.deleted_at is null and bay.branch_id = any(scope_branch_ids)
      group by branch_row.name, bay.id, bay.name, bay.active) rows;
  when 'DELIVERY_OVERRIDES' then
    if not app_private.delivery_user_is_lead(organization, export_row.requested_by) then
      return '[]'::jsonb;
    end if;
    select coalesce(jsonb_agg(item order by item ->> 'allowed_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'DLV-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name,
        'allowed_on', (case_row.payment_override_at at time zone 'Asia/Kolkata')::date,
        'allowed_by', (select full_name from public.profiles where id = case_row.payment_override_by),
        'reason', case_row.payment_override_reason,
        'balance_now', (app_private.delivery_payment_position(case_row)->>'due_now')::numeric,
        'stage', initcap(lower(case_row.status)), 'gate_pass', case_row.gate_pass_number) as item
      from public.delivery_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids) and case_row.payment_override_at is not null
        and (case_row.payment_override_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  when 'DELIVERY_FEEDBACK' then
    select coalesce(jsonb_agg(item order by item ->> 'delivered_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'DLV-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'delivered_on', (case_row.delivered_at at time zone 'Asia/Kolkata')::date,
        'delivered_by', (select full_name from public.profiles where id = case_row.delivered_by),
        'feedback', coalesce(initcap(lower(replace(feedback.status, '_', ' '))), 'Not requested'),
        'rating', feedback.rating, 'comments', feedback.comments) as item
      from public.delivery_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.feedback_requests feedback on feedback.delivery_case_id = case_row.id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids) and case_row.status = 'DELIVERED'
        and (case_row.delivered_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  else
    result := '[]'::jsonb;
  end case;
  return result;
end;
$$;
revoke all on function app_private.delivery_report_rows(public.report_exports) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_report_export_payload(uuid)'::regprocedure);
  old_text text := $o$  elsif export_row.report_key like 'RTO\_%' then$o$;
  new_text text := $n$  elsif export_row.report_key like 'DELIVERY\_%' then
    result := app_private.delivery_report_rows(export_row);
  elsif export_row.report_key like 'RTO\_%' then$n$;
begin
  if position('delivery_report_rows' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_report_export_payload anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ Feedback for both roles
-- The Delivery Executive now has the Feedback page too; they see the customers of cars they
-- delivered or were given. The Delivery Manager sees every delivered car in their branches.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_delivery_feedback_workspace_page(text,text,integer,integer)'::regprocedure);
  old_text text := $o$      and delivery_row.status = 'DELIVERED'
      and case when delivery_row.branch_id = any(branch_wide_ids) then true$o$;
  new_text text := $n$      and delivery_row.status = 'DELIVERED'
      -- Executives: their own deliveries (Delivery desk, 2026-12-17).
      and (app_private.is_delivery_lead(current_organization_id)
           or not exists (select 1 from public.user_role_assignments assignment_row
                          join public.roles role_row on role_row.id = assignment_row.role_id
                          where assignment_row.user_id = auth.uid() and assignment_row.active
                            and role_row.role_key = 'delivery_executive')
           or delivery_row.assigned_user_id = auth.uid() or delivery_row.delivered_by = auth.uid())
      and case when delivery_row.branch_id = any(branch_wide_ids) then true$n$;
begin
  if position('Delivery desk, 2026-12-17' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_delivery_feedback_workspace_page anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- The Feedback page's functions were callable signed out; only the signed-in desk uses them.
revoke execute on function public.get_delivery_feedback_workspace_page(text, text, integer, integer) from public, anon;
revoke execute on function public.capture_delivery_feedback(uuid, bigint, smallint, text, uuid) from public, anon;
revoke execute on function public.request_delivery_feedback(uuid, text, uuid) from public, anon;
grant execute on function public.get_delivery_feedback_workspace_page(text, text, integer, integer) to authenticated;
grant execute on function public.capture_delivery_feedback(uuid, bigint, smallint, text, uuid) to authenticated;
grant execute on function public.request_delivery_feedback(uuid, text, uuid) to authenticated;
