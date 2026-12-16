-- RTO desk: My Performance, reports, the Sales card, and the places outside the desk that knew the
-- old RTO statuses (owner plan 2026-12-16). Shared functions are patched from their live
-- definition; each anchor must match exactly once, and a patch already applied is skipped.
--
--   * the old operations desk refuses RTO (USE_RTO_DESK): cases open from the booking and are
--     worked on the RTO desk,
--   * Delivery cannot mark a car Delivered until it has a registration number or a valid temporary
--     registration (DELIVERY_NEEDS_REGISTRATION) -- plate and RC may follow,
--   * the booking's Sales Consultant may upload RTO papers,
--   * the RTO Executive gets Reports,
--   * status lists elsewhere learn DOCUMENTS / QUERY_RAISED / TEMPORARY / COMPLETED.

-- ------------------------------------------------------------------ shared status helpers
do $patch$
declare
  definition text := pg_get_functiondef('app_private.operational_case_status_valid(text,text)'::regprocedure);
  old_text text := $o$'NEW', 'DOCUMENTS_PENDING', 'SUBMITTED', 'IN_PROCESS', 'REGISTERED', 'CANCELLED'$o$;
  new_text text := $n$'DOCUMENTS', 'SUBMITTED', 'QUERY_RAISED', 'TEMPORARY', 'REGISTERED', 'COMPLETED', 'CANCELLED'$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'operational_case_status_valid RTO anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.operational_case_terminal(text,text)'::regprocedure);
  old_text text := $o$when 'RTO' then upper(target_status) in ('REGISTERED', 'CANCELLED')$o$;
  new_text text := $n$when 'RTO' then upper(target_status) in ('COMPLETED', 'CANCELLED')$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'operational_case_terminal RTO anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ old desk: RTO moved out
do $patch$
declare
  target regprocedure;
  definition text;
  old_text text := $o$  if upper(btrim(coalesce(target_department, ''))) = 'FINANCE' then
    raise exception using errcode = '42501', message = 'USE_FINANCE_DESK';
  end if;$o$;
  new_text text := $n$  if upper(btrim(coalesce(target_department, ''))) = 'FINANCE' then
    raise exception using errcode = '42501', message = 'USE_FINANCE_DESK';
  end if;
  if upper(btrim(coalesce(target_department, ''))) = 'RTO' then
    raise exception using errcode = '42501', message = 'USE_RTO_DESK';
  end if;$n$;
begin
  foreach target in array array[
    'public.update_operational_case(text,uuid,bigint,text,jsonb,text,uuid)'::regprocedure,
    'public.create_operational_case(text,uuid,uuid,uuid,text,timestamp with time zone,text,uuid)'::regprocedure]
  loop
    definition := pg_get_functiondef(target);
    continue when position('USE_RTO_DESK' in definition) > 0;
    if array_length(string_to_array(definition, old_text), 1) <> 2 then
      raise exception '% USE_FINANCE_DESK anchor not found once', target;
    end if;
    execute replace(definition, old_text, new_text);
  end loop;
end;
$patch$;

-- Delivery: Delivered needs a registration number or a valid temporary registration.
do $patch$
declare
  definition text := pg_get_functiondef('public.update_operational_case(text,uuid,bigint,text,jsonb,text,uuid)'::regprocedure);
  old_text text := $o$    ) then raise exception using errcode = '22023', message = 'DELIVERY_EVIDENCE_REQUIRED'; end if;
$o$;
  new_text text := $n$    ) then raise exception using errcode = '22023', message = 'DELIVERY_EVIDENCE_REQUIRED'; end if;
    -- Registered, or a temporary registration still valid (RTO plan 2026-12-16).
    if normalized_status = 'DELIVERED' and current_status <> 'DELIVERED' and case_booking_id is not null
       and not app_private.booking_rto_cleared(case_booking_id) then
      raise exception using errcode = '23514', message = 'DELIVERY_NEEDS_REGISTRATION';
    end if;
$n$;
begin
  if position('DELIVERY_NEEDS_REGISTRATION' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'update_operational_case DELIVERY_EVIDENCE_REQUIRED anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- Delivery list rows say whether the car is registered; RTO rows count Documents as pending.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_operational_case_workspace_page(text,text,text,date,date,integer,integer,text,text)'::regprocedure);
  old_delivery text := $o$          'insured', app_private.booking_insured(page_row.booking_id),
          'scheduled_at', delivery_row.scheduled_at,$o$;
  new_delivery text := $n$          'insured', app_private.booking_insured(page_row.booking_id),
          'registered', app_private.booking_rto_cleared(page_row.booking_id),
          'registration_number', (select coalesce(r.registration_number, case when r.status = 'TEMPORARY' then r.tr_number end)
                                  from public.rto_cases r where r.booking_id = page_row.booking_id
                                    and r.deleted_at is null and r.status <> 'CANCELLED' limit 1),
          'scheduled_at', delivery_row.scheduled_at,$n$;
  old_pending text := $o$('DOCUMENTS_PENDING', 'QUOTE_PENDING', 'NEW')$o$;
  new_pending text := $n$('DOCUMENTS_PENDING', 'QUOTE_PENDING', 'NEW', 'DOCUMENTS')$n$;
begin
  if position('booking_rto_cleared' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_delivery), 1) <> 2 then
    raise exception 'get_operational_case_workspace_page delivery anchor not found once';
  end if;
  if array_length(string_to_array(definition, old_pending), 1) < 2 then
    raise exception 'get_operational_case_workspace_page pending anchor not found';
  end if;
  execute replace(replace(definition, old_delivery, new_delivery), old_pending, new_pending);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_sales_consultant_dashboard_summary(text)'::regprocedure);
  old_text text := $o$case_row.status in ('NEW', 'DOCUMENTS_PENDING', 'SUBMITTED', 'IN_PROCESS')$o$;
  new_text text := $n$case_row.status in ('DOCUMENTS', 'SUBMITTED', 'QUERY_RAISED', 'TEMPORARY')$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_sales_consultant_dashboard_summary RTO anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.report_email_payload(uuid,uuid,text,text,date,date)'::regprocedure);
  old_text text := $o$      when 'rto' then case_table := 'rto_cases'; done_sql := $q$status = 'REGISTERED'$q$;
        done_at_sql := 'coalesce(completed_at, updated_at)'; open_sql := $q$status not in ('REGISTERED', 'CANCELLED')$q$;$o$;
  new_text text := $n$      when 'rto' then case_table := 'rto_cases'; done_sql := $q$status in ('REGISTERED', 'COMPLETED')$q$;
        done_at_sql := 'coalesce(registered_at, completed_at, updated_at)';
        open_sql := $q$status not in ('REGISTERED', 'COMPLETED', 'CANCELLED')$q$;$n$;
begin
  if position('coalesce(registered_at, completed_at, updated_at)' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'report_email_payload rto anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ Sales may upload RTO papers
do $patch$
declare
  definition text := pg_get_functiondef('public.authorize_object_action(uuid,uuid,text,uuid,text)'::regprocedure);
  old_text text := $o$    when 'rto_case' then exists (
      select 1 from public.rto_cases resource_row
      where resource_row.id = target_resource_id
        and resource_row.organization_id = target_organization_id
        and (target_branch_id is null or resource_row.branch_id = target_branch_id)
        and app_private.can_access_record(resource_row.organization_id, resource_row.branch_id, null, resource_row.assigned_user_id)
    )$o$;
  new_text text := $n$    when 'rto_case' then exists (
      select 1 from public.rto_cases resource_row
      where resource_row.id = target_resource_id
        and resource_row.organization_id = target_organization_id
        and (target_branch_id is null or resource_row.branch_id = target_branch_id)
        and (app_private.can_access_record(resource_row.organization_id, resource_row.branch_id, null, resource_row.assigned_user_id)
          -- The booking's Sales Consultant (RTO plan 2026-12-16).
          or exists (
            select 1 from public.bookings booking_row
            where booking_row.id = resource_row.booking_id and booking_row.deleted_at is null
              and app_private.has_permission(resource_row.organization_id, 'booking.view')
              and app_private.can_access_record(resource_row.organization_id, booking_row.branch_id,
                booking_row.team_id, booking_row.assigned_user_id)))
    )$n$;
begin
  if position('RTO plan 2026-12-16' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'authorize_object_action rto_case anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ RTO Executive gets Reports
do $patch$
declare
  definition text := pg_get_functiondef('app_private.operations_executive_permissions(text)'::regprocedure);
  old_text text := $o$when 'rto_executive' then array['rto.view', 'rto.manage']$o$;
  new_text text := $n$when 'rto_executive' then array['rto.view', 'rto.manage', 'report.view', 'report.export']$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'operations_executive_permissions rto anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.role_permissions (role_id, permission_id)
select role_row.id, permission_row.id
from public.roles role_row
cross join public.permissions permission_row
where role_row.role_key = 'rto_executive' and role_row.system_role
  and permission_row.permission_key in ('report.view', 'report.export')
on conflict do nothing;
select set_config('request.jwt.claims', '', true);

-- ------------------------------------------------------------------ My Performance
create or replace function public.get_rto_performance(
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
  organization uuid := app_private.rto_actor_org('rto.view');
  lead boolean := app_private.is_rto_lead(organization);
  person uuid := coalesce(target_user_id, auth.uid());
  scope_branch_ids uuid[] := app_private.rto_branch_ids(organization);
  from_date date;
  to_date date;
  result jsonb;
begin
  if person <> auth.uid() and not lead then
    raise exception using errcode = '42501', message = 'RTO_LEAD_REQUIRED';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  from_date := coalesce(target_from_date, date_trunc('month', now() at time zone target_timezone)::date);
  to_date := coalesce(target_to_date, (now() at time zone target_timezone)::date);
  if from_date > to_date or to_date - from_date > 400 then
    raise exception using errcode = '22023', message = 'INVALID_RTO_PERIOD';
  end if;

  with events as materialized (
    select event_row.*, (event_row.created_at at time zone target_timezone)::date as day
    from public.rto_case_events event_row
    join public.rto_cases case_row on case_row.id = event_row.rto_case_id
    where event_row.organization_id = organization and case_row.branch_id = any(scope_branch_ids)
      and event_row.created_at >= from_date::timestamp at time zone target_timezone
      and event_row.created_at < (to_date + 1)::timestamp at time zone target_timezone
  ), mine as materialized (
    select * from events where actor_id = person
  ), my_registered as materialized (
    select case_row.*, booking_row.created_at as booked_at, office_row.code as office_code, office_row.name as office_name
    from public.rto_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    left join public.rto_offices office_row on office_row.id = case_row.rto_office_id
    where case_row.id in (select rto_case_id from mine where event = 'registered')
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', from_date, 'to', to_date),
    'person', jsonb_build_object('id', person, 'name', (select full_name from public.profiles where id = person)),
    'is_lead', lead,
    'kpis', jsonb_build_object(
      'open_now', (select count(*) from public.rto_cases c where c.organization_id = organization
                   and c.assigned_user_id = person and c.deleted_at is null and c.branch_id = any(scope_branch_ids)
                   and c.status not in ('COMPLETED', 'CANCELLED')),
      'taken', (select count(*) from mine where event = 'taken'),
      'submitted', (select count(*) from mine where event in ('submitted', 'resubmitted')),
      'queries', (select count(*) from mine where event = 'query_raised'),
      'temporary', (select count(*) from mine where event = 'temporary_issued'),
      'registered', (select count(*) from mine where event = 'registered'),
      'plates_fitted', (select count(*) from mine where event = 'plate_fitted'),
      'fitments_uploaded', (select count(*) from mine where event = 'fitment_uploaded'),
      'rc_handed', (select count(*) from mine where event = 'rc_handed'),
      'completed', (select count(*) from mine where event = 'completed'),
      'avg_days_booking_to_number', (select round(avg(extract(epoch from registered_at - booked_at) / 86400)::numeric, 1)
                                     from my_registered),
      'avg_days_submit_to_number', (select round(avg(extract(epoch from registered_at - submitted_at) / 86400)::numeric, 1)
                                    from my_registered where submitted_at is not null),
      'queries_per_submission', (select case when count(*) filter (where event = 'submitted') > 0
                                   then round(count(*) filter (where event = 'query_raised')::numeric
                                              / count(*) filter (where event = 'submitted'), 2) end from mine)),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', days.day::date,
        'submitted', (select count(*) from mine where day = days.day::date and event in ('submitted', 'resubmitted')),
        'registered', (select count(*) from mine where day = days.day::date and event = 'registered'),
        'handed', (select count(*) from mine where day = days.day::date and event = 'rc_handed')) order by days.day)
      from generate_series(from_date, to_date, interval '1 day') as days(day)), '[]'::jsonb),
    'offices', coalesce((
      select jsonb_agg(jsonb_build_object('office', office, 'registered', registered, 'avg_days', avg_days)
                       order by registered desc)
      from (select coalesce(office_code || ' ' || office_name, 'Not set') as office, count(*) as registered,
              round(avg(extract(epoch from registered_at - submitted_at) / 86400)::numeric, 1) as avg_days
            from my_registered group by 1) office_rows), '[]'::jsonb),
    'people', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('user_id', people.id, 'name', people.full_name,
        'open_now', (select count(*) from public.rto_cases c where c.organization_id = organization
                     and c.assigned_user_id = people.id and c.deleted_at is null and c.branch_id = any(scope_branch_ids)
                     and c.status not in ('COMPLETED', 'CANCELLED')),
        'submitted', (select count(*) from events where actor_id = people.id and event in ('submitted', 'resubmitted')),
        'registered', (select count(*) from events where actor_id = people.id and event = 'registered'),
        'queries', (select count(*) from events where actor_id = people.id and event = 'query_raised'),
        'rc_handed', (select count(*) from events where actor_id = people.id and event = 'rc_handed'))
        order by people.full_name)
      from public.profiles people
      where people.id in (select p from unnest(scope_branch_ids) b, lateral app_private.rto_desk_users(organization, b) p)
    ), '[]'::jsonb) end
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_rto_performance(date, date, uuid, text) from public, anon;
grant execute on function public.get_rto_performance(date, date, uuid, text) to authenticated;

-- ------------------------------------------------------------------ Sales side: RTO on a booking
-- For anyone who can see the booking (its Sales Consultant, their managers) or works RTO in its
-- branch. Read-only apart from document upload; money is never included.
create or replace function public.get_booking_rto(target_booking_id uuid default null, target_customer_id uuid default null)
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
    raise exception using errcode = '22023', message = 'INVALID_RTO_QUERY';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', case_row.id, 'branch_id', case_row.branch_id, 'case_number', 'RTO-' || booking_row.booking_number,
      'booking_id', booking_row.id, 'booking_number', booking_row.booking_number,
      'status', case_row.status, 'cleared', app_private.booking_rto_cleared(booking_row.id),
      'registration_type', case_row.registration_type,
      'assigned_user_name', (select full_name from public.profiles where id = case_row.assigned_user_id),
      'office', (select o.code || ' ' || o.name from public.rto_offices o where o.id = case_row.rto_office_id),
      'application_number', case_row.application_number, 'submitted_at', case_row.submitted_at,
      'query_reason', case when case_row.status = 'QUERY_RAISED' then case_row.query_reason end,
      'tr_number', case_row.tr_number, 'tr_valid_until', case_row.tr_valid_until,
      'registration_number', case_row.registration_number, 'registered_at', case_row.registered_at,
      'plate_stage', app_private.rto_plate_stage(case_row), 'rc_stage', app_private.rto_rc_stage(case_row),
      'close_reason', case_row.close_reason, 'updated_at', case_row.updated_at,
      'can_upload', app_private.can_attach_rto_document(case_row) and case_row.status not in ('CANCELLED', 'COMPLETED'),
      'documents', coalesce((
        select jsonb_agg(jsonb_build_object('id', d.id, 'document_type', d.document_type,
          'doc_group', d.doc_group, 'required', d.required, 'status', d.status, 'version', d.version,
          'auto_source', d.auto_source, 'reject_reason', d.reject_reason) order by d.doc_group, d.sort_order, d.document_type)
        from public.rto_case_documents d where d.rto_case_id = case_row.id and d.superseded_at is null), '[]'::jsonb))
      order by case_row.created_at desc)
    from public.rto_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id and booking_row.deleted_at is null
    where case_row.organization_id = organization and case_row.deleted_at is null
      and (target_booking_id is null or case_row.booking_id = target_booking_id)
      and (target_customer_id is null or case_row.customer_id = target_customer_id)
      and (
        (app_private.has_permission(organization, 'booking.view')
         and app_private.can_access_record(organization, booking_row.branch_id, booking_row.team_id, booking_row.assigned_user_id))
        or (app_private.has_permission(organization, 'rto.view')
            and app_private.can_access_branch(organization, case_row.branch_id)))
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_booking_rto(uuid, uuid) from public, anon;
grant execute on function public.get_booking_rto(uuid, uuid) to authenticated;

-- ------------------------------------------------------------------ reports
--   RTO_REGISTER           every case opened in the period: office, type, stage, numbers
--   RTO_PENDING            open cases not yet cleared, with delivery date and what blocks them
--   RTO_FEES               tax and fees paid in the period, one line per fee
--   RTO_PLATES_RC          registered cars whose plate or RC card is not done
--   RTO_TEMPORARY          temporary registrations issued or expiring in the period
--   RTO_TEAM               each RTO person's work in the period
--   RTO_COLLECTED_VS_PAID  quotation RTO amount against what was paid (RTO Manager only)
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
  'RTO_COLLECTED_VS_PAID'));

do $patch$
declare
  definition text := pg_get_functiondef('app_private.admin_report_permission(text)'::regprocedure);
  old_text text := $o$    when 'INSURANCE_PAYOUT' then array['insurance.view']$o$;
  new_text text := $n$    when 'INSURANCE_PAYOUT' then array['insurance.view']
    when 'RTO_REGISTER' then array['rto.view']
    when 'RTO_PENDING' then array['rto.view']
    when 'RTO_FEES' then array['rto.view']
    when 'RTO_PLATES_RC' then array['rto.view']
    when 'RTO_TEMPORARY' then array['rto.view']
    when 'RTO_TEAM' then array['rto.view']
    when 'RTO_COLLECTED_VS_PAID' then array['rto.view']$n$;
begin
  if position('RTO_REGISTER' in definition) > 0 then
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
    array[$o$      'INSURANCE_RENEWALS', 'INSURANCE_TEAM', 'INSURANCE_PAYOUT') then$o$,
          $n$      'INSURANCE_RENEWALS', 'INSURANCE_TEAM', 'INSURANCE_PAYOUT',
      'RTO_REGISTER', 'RTO_PENDING', 'RTO_FEES', 'RTO_PLATES_RC', 'RTO_TEMPORARY', 'RTO_TEAM',
      'RTO_COLLECTED_VS_PAID') then$n$],
    array[$o$ and normalized_key not like 'INSURANCE\_%' then$o$,
          $n$ and normalized_key not like 'INSURANCE\_%' and normalized_key not like 'RTO\_%' then$n$],
    array[$o$  if normalized_key = 'INSURANCE_PAYOUT' and not app_private.is_insurance_lead(current_organization_id) then$o$,
          $n$  if normalized_key = 'RTO_COLLECTED_VS_PAID' and not app_private.is_rto_lead(current_organization_id) then
    raise exception using errcode = '42501', message = 'REPORT_EXPORT_PERMISSION_REQUIRED';
  end if;
  if normalized_key = 'INSURANCE_PAYOUT' and not app_private.is_insurance_lead(current_organization_id) then$n$]];
  edit text[];
begin
  if position('RTO_COLLECTED_VS_PAID' in definition) > 0 then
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

create or replace function app_private.rto_report_rows(export_row public.report_exports)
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
  when 'RTO_REGISTER' then
    select coalesce(jsonb_agg(item order by item ->> 'opened' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'RTO-' || booking_row.booking_number, 'booking', booking_row.booking_number,
        'opened', (case_row.created_at at time zone 'Asia/Kolkata')::date, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'buyer', initcap(lower(case_row.buyer_type)), 'type', initcap(lower(case_row.registration_type)),
        'office', office_row.code, 'chassis', case_row.chassis_number,
        'documents', (select count(*) filter (where d.status = 'VERIFIED') || '/' || count(*)
                      from public.rto_case_documents d where d.rto_case_id = case_row.id
                        and d.superseded_at is null and d.required),
        'tax_paid', case when case_row.tax_paid_at is not null then 'Yes' else 'No' end,
        'application_number', case_row.application_number,
        'submitted_on', (case_row.submitted_at at time zone 'Asia/Kolkata')::date,
        'queries', case_row.query_count, 'temporary_number', case_row.tr_number,
        'registration_number', case_row.registration_number,
        'registered_on', (case_row.registered_at at time zone 'Asia/Kolkata')::date,
        'stage', initcap(replace(lower(case_row.status), '_', ' ')),
        'assigned_to', profile_row.full_name, 'expected_delivery', booking_row.expected_delivery_date,
        'close_reason', case_row.close_reason) as item
      from public.rto_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.rto_offices office_row on office_row.id = case_row.rto_office_id
      left join public.profiles profile_row on profile_row.id = case_row.assigned_user_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids)
        and (case_row.created_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  when 'RTO_PENDING' then
    select coalesce(jsonb_agg(item order by item ->> 'expected_delivery' nulls last), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'RTO-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'expected_delivery', booking_row.expected_delivery_date,
        'days_left', booking_row.expected_delivery_date - current_date,
        'stage', initcap(replace(lower(case_row.status), '_', ' ')), 'office', office_row.code,
        'days_on_vahan', case when case_row.status in ('SUBMITTED', 'QUERY_RAISED')
                              then current_date - (case_row.submitted_at at time zone 'Asia/Kolkata')::date end,
        'query', case when case_row.status = 'QUERY_RAISED' then case_row.query_reason end,
        'blocked_by', array_to_string(app_private.rto_submit_blockers(case_row), '; '),
        'missing_documents', (select string_agg(d.document_type, ', ' order by d.sort_order)
                              from public.rto_case_documents d where d.rto_case_id = case_row.id
                                and d.superseded_at is null and d.required and d.status in ('MISSING', 'REJECTED')),
        'assigned_to', profile_row.full_name) as item
      from public.rto_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.rto_offices office_row on office_row.id = case_row.rto_office_id
      left join public.profiles profile_row on profile_row.id = case_row.assigned_user_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids)
        and case_row.status in ('DOCUMENTS', 'SUBMITTED', 'QUERY_RAISED')
        and not app_private.booking_rto_cleared(case_row.booking_id)
      limit 10000) rows;
  when 'RTO_FEES' then
    select coalesce(jsonb_agg(item order by item ->> 'paid_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'RTO-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'office', office_row.code, 'fee', payment_row.name,
        'fee_code', payment_row.fee_code, 'amount', payment_row.amount, 'paid_on', payment_row.paid_on,
        'mode', initcap(lower(payment_row.payment_mode)), 'reference', payment_row.reference,
        'recorded_by', profile_row.full_name,
        'voided', case when payment_row.voided_at is not null then 'Yes: ' || payment_row.void_reason else 'No' end) as item
      from public.rto_case_payments payment_row
      join public.rto_cases case_row on case_row.id = payment_row.rto_case_id
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.rto_offices office_row on office_row.id = case_row.rto_office_id
      left join public.profiles profile_row on profile_row.id = payment_row.created_by
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids)
        and payment_row.paid_on between from_date and to_date
      limit 10000) rows;
  when 'RTO_PLATES_RC' then
    select coalesce(jsonb_agg(item order by item ->> 'registered_on'), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'RTO-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'registration_number', case_row.registration_number,
        'registered_on', (case_row.registered_at at time zone 'Asia/Kolkata')::date,
        'plate', initcap(replace(lower(app_private.rto_plate_stage(case_row)), '_', ' ')),
        'plate_vendor', case_row.plate_vendor, 'plate_order', case_row.plate_order_number,
        'rc', initcap(replace(lower(app_private.rto_rc_stage(case_row)), '_', ' ')),
        'rc_tracking', case_row.rc_tracking,
        'days_since_number', current_date - (case_row.registered_at at time zone 'Asia/Kolkata')::date,
        'delivered', coalesce((select 'Yes' from public.delivery_cases dc where dc.booking_id = case_row.booking_id
                                 and dc.status = 'DELIVERED' and dc.deleted_at is null limit 1), 'No'),
        'assigned_to', profile_row.full_name) as item
      from public.rto_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.profiles profile_row on profile_row.id = case_row.assigned_user_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids) and case_row.status = 'REGISTERED'
      limit 10000) rows;
  when 'RTO_TEMPORARY' then
    select coalesce(jsonb_agg(item order by item ->> 'valid_until'), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'RTO-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'temporary_number', case_row.tr_number,
        'issued_on', (case_row.tr_issued_at at time zone 'Asia/Kolkata')::date, 'valid_until', case_row.tr_valid_until,
        'days_left', case_row.tr_valid_until - current_date, 'type', initcap(lower(case_row.registration_type)),
        'stage', initcap(replace(lower(case_row.status), '_', ' ')),
        'registration_number', case_row.registration_number, 'assigned_to', profile_row.full_name) as item
      from public.rto_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.profiles profile_row on profile_row.id = case_row.assigned_user_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids) and case_row.tr_number is not null
        and ((case_row.tr_issued_at at time zone 'Asia/Kolkata')::date between from_date and to_date
             or case_row.tr_valid_until between from_date and to_date)
      limit 10000) rows;
  when 'RTO_TEAM' then
    select coalesce(jsonb_agg(item order by item ->> 'person'), '[]'::jsonb) into result from (
      select jsonb_build_object('person', profile_row.full_name,
        'open_now', (select count(*) from public.rto_cases c where c.organization_id = organization
                     and c.assigned_user_id = profile_row.id and c.deleted_at is null and c.branch_id = any(scope_branch_ids)
                     and c.status not in ('COMPLETED', 'CANCELLED')),
        'taken', count(*) filter (where event_row.event = 'taken'),
        'documents_verified', count(*) filter (where event_row.event in ('document_verify', 'document_seen_offline')),
        'fees_paid', count(*) filter (where event_row.event = 'payment_added'),
        'submitted', count(*) filter (where event_row.event in ('submitted', 'resubmitted')),
        'queries', count(*) filter (where event_row.event = 'query_raised'),
        'temporary', count(*) filter (where event_row.event = 'temporary_issued'),
        'registered', count(*) filter (where event_row.event = 'registered'),
        'plates_fitted', count(*) filter (where event_row.event = 'plate_fitted'),
        'rc_handed', count(*) filter (where event_row.event = 'rc_handed')) as item
      from public.profiles profile_row
      left join public.rto_case_events event_row
        on event_row.actor_id = profile_row.id and event_row.organization_id = organization
       and (event_row.created_at at time zone 'Asia/Kolkata')::date between from_date and to_date
       and exists (select 1 from public.rto_cases c where c.id = event_row.rto_case_id and c.branch_id = any(scope_branch_ids))
      where profile_row.id in (select person from unnest(scope_branch_ids) b,
                                 lateral app_private.rto_desk_users(organization, b) person)
      group by profile_row.id, profile_row.full_name) rows;
  when 'RTO_COLLECTED_VS_PAID' then
    if not app_private.rto_user_is_lead(organization, export_row.requested_by) then
      return '[]'::jsonb;
    end if;
    select coalesce(jsonb_agg(item order by item ->> 'registered_on' desc nulls last), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'RTO-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'office', office_row.code,
        'type', initcap(lower(case_row.registration_type)),
        'registered_on', (case_row.registered_at at time zone 'Asia/Kolkata')::date,
        'collected_on_quotation', case_row.quoted_amount, 'estimated', case_row.estimated_amount,
        'paid', case_row.paid_amount,
        'difference', case when case_row.quoted_amount is not null then case_row.quoted_amount - case_row.paid_amount end,
        'stage', initcap(replace(lower(case_row.status), '_', ' '))) as item
      from public.rto_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.rto_offices office_row on office_row.id = case_row.rto_office_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids) and case_row.paid_amount > 0
        and coalesce((case_row.registered_at at time zone 'Asia/Kolkata')::date,
                     (case_row.tax_paid_at at time zone 'Asia/Kolkata')::date) between from_date and to_date
      limit 10000) rows;
  else
    result := '[]'::jsonb;
  end case;
  return result;
end;
$$;
revoke all on function app_private.rto_report_rows(public.report_exports) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_report_export_payload(uuid)'::regprocedure);
  old_text text := $o$  elsif export_row.report_key like 'INSURANCE\_%' then$o$;
  new_text text := $n$  elsif export_row.report_key like 'RTO\_%' then
    result := app_private.rto_report_rows(export_row);
  elsif export_row.report_key like 'INSURANCE\_%' then$n$;
begin
  if position('rto_report_rows' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_report_export_payload anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
