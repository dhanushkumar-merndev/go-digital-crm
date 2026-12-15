-- Finance desk, part 5 (owner plan 2026-12-14):
--   * Finance Executives may export reports (Reports is on their menu).
--   * The booking's Sales Consultant may upload (and open) files on its finance case; only the
--     Finance desk changes the case.
--   * The old generic operations desk no longer creates or changes Finance cases.
--   * Six Finance reports in the existing export pipeline; Payout is for the Finance Manager only.
--   * My Performance, the Activity Log and the finance card the Sales side shows on a booking.

-- ------------------------------------------------------------------ executive may export
do $patch$
declare
  definition text := pg_get_functiondef('app_private.operations_executive_permissions(text)'::regprocedure);
  old_text text := $o$when 'finance_executive' then array['finance.view', 'finance.manage']$o$;
  new_text text := $n$when 'finance_executive' then array['finance.view', 'finance.manage', 'report.view', 'report.export']$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'operations_executive_permissions anchor not found';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.role_permissions (role_id, permission_id)
select role_row.id, permission_row.id
from public.roles role_row
cross join public.permissions permission_row
where role_row.role_key = 'finance_executive' and role_row.system_role
  and permission_row.permission_key in ('report.view', 'report.export')
on conflict do nothing;
select set_config('request.jwt.claims', '', true);

-- ------------------------------------------------------------------ Sales may upload loan papers
do $patch$
declare
  definition text := pg_get_functiondef('public.authorize_object_action(uuid,uuid,text,uuid,text)'::regprocedure);
  old_text text := $o$    when 'finance_case' then exists (
      select 1 from public.finance_cases resource_row
      where resource_row.id = target_resource_id
        and resource_row.organization_id = target_organization_id
        and (target_branch_id is null or resource_row.branch_id = target_branch_id)
        and app_private.can_access_record(resource_row.organization_id, resource_row.branch_id, null, resource_row.assigned_user_id)
    )$o$;
  new_text text := $n$    when 'finance_case' then exists (
      select 1 from public.finance_cases resource_row
      where resource_row.id = target_resource_id
        and resource_row.organization_id = target_organization_id
        and (target_branch_id is null or resource_row.branch_id = target_branch_id)
        and (app_private.can_access_record(resource_row.organization_id, resource_row.branch_id, null, resource_row.assigned_user_id)
          -- The booking's Sales Consultant (finance plan 2026-12-14).
          or exists (
            select 1 from public.bookings booking_row
            where booking_row.id = resource_row.booking_id and booking_row.deleted_at is null
              and app_private.has_permission(resource_row.organization_id, 'booking.view')
              and app_private.can_access_record(resource_row.organization_id, booking_row.branch_id,
                booking_row.team_id, booking_row.assigned_user_id)))
    )$n$;
begin
  if position('The booking''s Sales Consultant (finance plan' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'authorize_object_action finance_case anchor not found';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ generic desk: not for Finance
do $patch$
declare
  target regprocedure;
  definition text;
  guard text := E'\nbegin\n  if upper(btrim(coalesce(target_department, \'\'))) = \'FINANCE\' then\n'
    || E'    raise exception using errcode = \'42501\', message = \'USE_FINANCE_DESK\';\n  end if;\n';
begin
  foreach target in array array[
    'public.update_operational_case(text,uuid,bigint,text,jsonb,text,uuid)'::regprocedure,
    'public.create_operational_case(text,uuid,uuid,uuid,text,timestamp with time zone,text,uuid)'::regprocedure]
  loop
    definition := pg_get_functiondef(target);
    if position('USE_FINANCE_DESK' in definition) > 0 then
      continue;
    end if;
    if position(E'\nbegin\n' in definition) = 0 then
      raise exception '% begin anchor not found', target;
    end if;
    execute regexp_replace(definition, E'\nbegin\n', guard);
  end loop;
end;
$patch$;

-- ------------------------------------------------------------------ reports
--   FINANCE_CASE_REGISTER     every case in the period with loan, lender, documents and stage
--   FINANCE_LENDERS           per lender: applications, approved, rejected, approval rate, days
--   FINANCE_DISBURSEMENTS     disbursed loans with DO, UTR and the payment posted to the booking
--   FINANCE_PENDING_DOCUMENTS open cases still waiting for documents, oldest first
--   FINANCE_TEAM              each Finance person's work in the period
--   FINANCE_PAYOUT            payout expected and received per case (Finance Manager only)
alter table public.report_exports drop constraint if exists report_exports_report_key_check;
alter table public.report_exports add constraint report_exports_report_key_check check (report_key in (
  'LEADS', 'CALLS', 'APPOINTMENTS', 'SALES', 'INVENTORY', 'MARKETING', 'USER_ACTIVITY',
  'USER_DISTRIBUTION', 'LOGIN_SECURITY', 'BRANCH_USAGE', 'ASSIGNMENT_HEALTH', 'MODULE_USAGE',
  'INTEGRATION_HEALTH', 'INTEGRATION_ERRORS', 'AI_USAGE', 'AUDIT_EXPORT',
  'INVENTORY_STOCK_REGISTER', 'INVENTORY_AGEING', 'INVENTORY_REQUESTS', 'INVENTORY_REPLACEMENTS',
  'INVENTORY_TRANSFERS', 'INVENTORY_FLEET', 'INVENTORY_ACCESSORIES', 'INVENTORY_TEAM',
  'FINANCE_CASE_REGISTER', 'FINANCE_LENDERS', 'FINANCE_DISBURSEMENTS', 'FINANCE_PENDING_DOCUMENTS',
  'FINANCE_TEAM', 'FINANCE_PAYOUT'));

do $patch$
declare
  definition text := pg_get_functiondef('app_private.admin_report_permission(text)'::regprocedure);
  old_text text := $o$    when 'AUDIT_EXPORT' then array['audit.view']$o$;
  new_text text := $n$    when 'AUDIT_EXPORT' then array['audit.view']
    when 'FINANCE_CASE_REGISTER' then array['finance.view']
    when 'FINANCE_LENDERS' then array['finance.view']
    when 'FINANCE_DISBURSEMENTS' then array['finance.view']
    when 'FINANCE_PENDING_DOCUMENTS' then array['finance.view']
    when 'FINANCE_TEAM' then array['finance.view']
    when 'FINANCE_PAYOUT' then array['finance.view']$n$;
begin
  if position('FINANCE_CASE_REGISTER' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'admin_report_permission anchor not found';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.request_report_export(text,uuid,uuid,text,date,date)'::regprocedure);
  edits text[][] := array[
    array[$o$      'INVENTORY_TRANSFERS', 'INVENTORY_FLEET', 'INVENTORY_ACCESSORIES', 'INVENTORY_TEAM') then$o$,
          $n$      'INVENTORY_TRANSFERS', 'INVENTORY_FLEET', 'INVENTORY_ACCESSORIES', 'INVENTORY_TEAM',
      'FINANCE_CASE_REGISTER', 'FINANCE_LENDERS', 'FINANCE_DISBURSEMENTS', 'FINANCE_PENDING_DOCUMENTS',
      'FINANCE_TEAM', 'FINANCE_PAYOUT') then$n$],
    array[$o$       and normalized_key not like 'INVENTORY\_%' then$o$,
          $n$       and normalized_key not like 'INVENTORY\_%' and normalized_key not like 'FINANCE\_%' then$n$],
    array[$o$  if target_from is not null and target_to is not null and target_from > target_to then$o$,
          $n$  if normalized_key = 'FINANCE_PAYOUT' and not app_private.is_finance_lead(current_organization_id) then
    raise exception using errcode = '42501', message = 'REPORT_EXPORT_PERMISSION_REQUIRED';
  end if;
  if target_from is not null and target_to is not null and target_from > target_to then$n$]];
  edit text[];
begin
  if position('FINANCE_PAYOUT' in definition) > 0 then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if position(edit[1] in definition) = 0 then
      raise exception 'request_report_export anchor not found: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  execute definition;
end;
$patch$;

-- Same test as is_finance_lead, for a named user (the worker runs without a session).
create or replace function app_private.finance_user_is_lead(target_organization_id uuid, target_user_id uuid)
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
      and role_row.role_key in ('finance_manager', 'client_admin', 'system_administrator'));
$$;
revoke all on function app_private.finance_user_is_lead(uuid, uuid) from public, anon, authenticated;

create or replace function app_private.finance_report_rows(export_row public.report_exports)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := export_row.organization_id;
  branch_ids uuid[] := app_private.report_branch_ids(export_row.organization_id, export_row.requested_by, export_row.branch_id);
  from_date date := coalesce(export_row.period_from, date_trunc('month', now() at time zone 'Asia/Kolkata')::date);
  to_date date := coalesce(export_row.period_to, (now() at time zone 'Asia/Kolkata')::date);
  result jsonb;
begin
  case export_row.report_key
  when 'FINANCE_CASE_REGISTER' then
    select coalesce(jsonb_agg(item order by item ->> 'opened' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'FIN-' || booking_row.booking_number, 'booking', booking_row.booking_number,
        'opened', (case_row.created_at at time zone 'Asia/Kolkata')::date, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'applicant', initcap(replace(case_row.applicant_type, '_', ' ')),
        'on_road_price', coalesce(case_row.on_road_price, booking_row.total_value), 'loan_amount', case_row.loan_amount,
        'lenders', (select string_agg(a.lender_name || ' (' || initcap(replace(a.status, '_', ' ')) || ')', ', ')
                    from public.finance_applications a where a.finance_case_id = case_row.id),
        'chosen_lender', (select a.lender_name from public.finance_applications a where a.id = case_row.chosen_application_id),
        'documents', (select count(*) filter (where d.status in ('RECEIVED', 'VERIFIED')) || '/' || count(*)
                      from public.finance_case_documents d where d.finance_case_id = case_row.id
                        and d.superseded_at is null and d.required),
        'stage', initcap(replace(case_row.status, '_', ' ')), 'assigned_to', profile_row.full_name,
        'expected_delivery', booking_row.expected_delivery_date, 'disbursed_amount', case_row.disbursed_amount,
        'close_reason', case_row.close_reason) as item
      from public.finance_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.profiles profile_row on profile_row.id = case_row.assigned_user_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(branch_ids)
        and (case_row.created_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  when 'FINANCE_LENDERS' then
    select coalesce(jsonb_agg(item order by (item ->> 'applications')::int desc), '[]'::jsonb) into result from (
      select jsonb_build_object('lender', a.lender_name, 'applications', count(*),
        'approved', count(*) filter (where a.status = 'APPROVED'),
        'rejected', count(*) filter (where a.status = 'REJECTED'),
        'queries', count(*) filter (where a.query_raised_at is not null),
        'approval_rate_percent', case when count(*) filter (where a.status in ('APPROVED', 'REJECTED')) > 0
          then round(count(*) filter (where a.status = 'APPROVED') * 100.0
                     / count(*) filter (where a.status in ('APPROVED', 'REJECTED')), 1) end,
        'avg_days_to_decide', round(avg(extract(epoch from a.decided_at - a.submitted_at) / 86400)
                                    filter (where a.decided_at is not null)::numeric, 1),
        'avg_rate_percent', round(avg(a.interest_rate) filter (where a.status = 'APPROVED'), 2),
        'sanctioned_total', coalesce(sum(a.sanctioned_amount) filter (where a.status = 'APPROVED'), 0)) as item
      from public.finance_applications a
      join public.finance_cases case_row on case_row.id = a.finance_case_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(branch_ids)
        and (a.submitted_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      group by a.lender_name) rows;
  when 'FINANCE_DISBURSEMENTS' then
    select coalesce(jsonb_agg(item order by item ->> 'disbursed_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'FIN-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name,
        'lender', coalesce((select a.lender_name from public.finance_applications a where a.id = case_row.chosen_application_id), case_row.lender),
        'loan_amount', coalesce(case_row.loan_amount, case_row.approved_amount),
        'disbursed_amount', coalesce(case_row.disbursed_amount, case_row.approved_amount),
        'disbursed_on', (coalesce(case_row.disbursed_at, case_row.updated_at) at time zone 'Asia/Kolkata')::date,
        'utr', case_row.disbursement_utr, 'do_number', case_row.do_number,
        'hypothecation', case_row.hypothecation_bank,
        'posted_to_booking', (select p.amount from public.booking_payments p where p.id = case_row.disbursement_payment_id),
        'days_from_booking', ((coalesce(case_row.disbursed_at, case_row.updated_at) at time zone 'Asia/Kolkata')::date
                              - (booking_row.created_at at time zone 'Asia/Kolkata')::date),
        'handled_by', profile_row.full_name) as item
      from public.finance_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.profiles profile_row on profile_row.id = case_row.assigned_user_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(branch_ids) and case_row.status = 'DISBURSED'
        and (coalesce(case_row.disbursed_at, case_row.updated_at) at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  when 'FINANCE_PENDING_DOCUMENTS' then
    select coalesce(jsonb_agg(item order by (item ->> 'days_open')::int desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'FIN-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'stage', initcap(replace(case_row.status, '_', ' ')),
        'days_open', current_date - (case_row.created_at at time zone 'Asia/Kolkata')::date,
        'missing', (select string_agg(d.document_type || case when d.applicant_role = 'CO_APPLICANT' then ' (co-applicant)' else '' end, ', ' order by d.sort_order)
                    from public.finance_case_documents d where d.finance_case_id = case_row.id
                      and d.superseded_at is null and d.required and d.status = 'MISSING'),
        'rejected', (select string_agg(d.document_type || ': ' || coalesce(d.reject_reason, ''), ', ')
                     from public.finance_case_documents d where d.finance_case_id = case_row.id
                       and d.superseded_at is null and d.status = 'REJECTED'),
        'last_asked', (case_row.documents_requested_at at time zone 'Asia/Kolkata')::date,
        'expected_delivery', booking_row.expected_delivery_date, 'assigned_to', profile_row.full_name) as item
      from public.finance_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.profiles profile_row on profile_row.id = case_row.assigned_user_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(branch_ids)
        and case_row.status not in ('DISBURSED', 'REJECTED', 'CANCELLED')
        and exists (select 1 from public.finance_case_documents d where d.finance_case_id = case_row.id
                    and d.superseded_at is null and d.required and d.status in ('MISSING', 'REJECTED'))
      limit 10000) rows;
  when 'FINANCE_TEAM' then
    select coalesce(jsonb_agg(item order by item ->> 'person'), '[]'::jsonb) into result from (
      select jsonb_build_object('person', profile_row.full_name,
        'open_now', (select count(*) from public.finance_cases c where c.organization_id = organization
                     and c.assigned_user_id = profile_row.id and c.deleted_at is null
                     and c.status not in ('DISBURSED', 'REJECTED', 'CANCELLED')),
        'taken', count(*) filter (where event_row.event = 'taken'),
        'applications_sent', count(*) filter (where event_row.event = 'application_submitted'),
        'approved', count(*) filter (where event_row.event = 'application_approved'),
        'queries_answered', count(*) filter (where event_row.event = 'application_under_review' and event_row.from_status = 'QUERY_RAISED'),
        'do_received', count(*) filter (where event_row.event = 'do_received'),
        'disbursed', count(*) filter (where event_row.event = 'disbursed'),
        'disbursed_amount', coalesce(sum((event_row.metadata ->> 'amount')::numeric) filter (where event_row.event = 'disbursed'), 0)) as item
      from public.profiles profile_row
      left join public.finance_case_events event_row
        on event_row.actor_id = profile_row.id and event_row.organization_id = organization
       and (event_row.created_at at time zone 'Asia/Kolkata')::date between from_date and to_date
       and exists (select 1 from public.finance_cases c where c.id = event_row.finance_case_id and c.branch_id = any(branch_ids))
      where profile_row.id in (select person from unnest(branch_ids) b,
                                 lateral app_private.finance_desk_users(organization, b) person)
      group by profile_row.id, profile_row.full_name) rows;
  when 'FINANCE_PAYOUT' then
    if not app_private.finance_user_is_lead(organization, export_row.requested_by) then
      return '[]'::jsonb;
    end if;
    select coalesce(jsonb_agg(item order by item ->> 'disbursed_on' desc nulls last), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'FIN-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name,
        'lender', (select a.lender_name from public.finance_applications a where a.id = case_row.chosen_application_id),
        'loan_amount', coalesce(case_row.disbursed_amount, case_row.loan_amount),
        'disbursed_on', (case_row.disbursed_at at time zone 'Asia/Kolkata')::date,
        'payout_percent', payout_row.payout_percent, 'payout_expected', payout_row.payout_expected,
        'payout_received', payout_row.payout_received, 'received_on', payout_row.payout_received_at,
        'payout_due', greatest(coalesce(payout_row.payout_expected, 0) - coalesce(payout_row.payout_received, 0), 0),
        'reference', payout_row.payout_reference) as item
      from public.finance_cases case_row
      join public.finance_case_payouts payout_row on payout_row.finance_case_id = case_row.id
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(branch_ids)
        and case_row.status in ('APPROVED', 'DO_RECEIVED', 'DISBURSED')
        and (coalesce(case_row.disbursed_at, case_row.updated_at) at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  else
    result := '[]'::jsonb;
  end case;
  return result;
end;
$$;
revoke all on function app_private.finance_report_rows(public.report_exports) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_report_export_payload(uuid)'::regprocedure);
  old_text text := $o$  elsif app_private.admin_report_permission(export_row.report_key) is not null then$o$;
  new_text text := $n$  elsif export_row.report_key like 'FINANCE\_%' then
    result := app_private.finance_report_rows(export_row);
  elsif app_private.admin_report_permission(export_row.report_key) is not null then$n$;
begin
  if position('finance_report_rows' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_report_export_payload anchor not found';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ My Performance
create or replace function public.get_finance_performance(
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
  organization uuid := app_private.finance_actor_org('finance.view');
  lead boolean := app_private.is_finance_lead(organization);
  person uuid := coalesce(target_user_id, auth.uid());
  branch_ids uuid[] := app_private.finance_branch_ids(organization);
  from_date date;
  to_date date;
  result jsonb;
begin
  if person <> auth.uid() and not lead then
    raise exception using errcode = '42501', message = 'FINANCE_LEAD_REQUIRED';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  from_date := coalesce(target_from_date, date_trunc('month', now() at time zone target_timezone)::date);
  to_date := coalesce(target_to_date, (now() at time zone target_timezone)::date);
  if from_date > to_date or to_date - from_date > 400 then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_PERIOD';
  end if;

  with events as materialized (
    select event_row.*, (event_row.created_at at time zone target_timezone)::date as day
    from public.finance_case_events event_row
    join public.finance_cases case_row on case_row.id = event_row.finance_case_id
    where event_row.organization_id = organization and case_row.branch_id = any(branch_ids)
      and event_row.created_at >= from_date::timestamp at time zone target_timezone
      and event_row.created_at < (to_date + 1)::timestamp at time zone target_timezone
  ), mine as materialized (
    select * from events where actor_id = person
  ), disbursed_cases as (
    select case_row.*, booking_row.created_at as booked_at from public.finance_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    where case_row.id in (select finance_case_id from mine where event = 'disbursed')
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', from_date, 'to', to_date),
    'person', jsonb_build_object('id', person, 'name', (select full_name from public.profiles where id = person)),
    'is_lead', lead,
    'kpis', jsonb_build_object(
      'open_now', (select count(*) from public.finance_cases c where c.organization_id = organization
                   and c.assigned_user_id = person and c.deleted_at is null
                   and c.status not in ('DISBURSED', 'REJECTED', 'CANCELLED')),
      'taken', (select count(*) from mine where event = 'taken'),
      'applications_sent', (select count(*) from mine where event = 'application_submitted'),
      'approved', (select count(*) from mine where event = 'application_approved'),
      'rejected', (select count(*) from mine where event = 'application_rejected'),
      'approval_rate', (select case when count(*) filter (where event in ('application_approved', 'application_rejected')) > 0
          then round(count(*) filter (where event = 'application_approved') * 100.0
                     / count(*) filter (where event in ('application_approved', 'application_rejected')), 1) end from mine),
      'queries_answered', (select count(*) from mine where event = 'application_under_review' and from_status = 'QUERY_RAISED'),
      'do_received', (select count(*) from mine where event = 'do_received'),
      'disbursed', (select count(*) from mine where event = 'disbursed'),
      'disbursed_amount', (select coalesce(sum((metadata ->> 'amount')::numeric), 0) from mine where event = 'disbursed'),
      'avg_days_booking_to_disbursal', (select round(avg(extract(epoch from disbursed_at - booked_at) / 86400)::numeric, 1)
                                        from disbursed_cases)),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', days.day::date,
        'sent', (select count(*) from mine where day = days.day::date and event = 'application_submitted'),
        'approved', (select count(*) from mine where day = days.day::date and event = 'application_approved'),
        'disbursed', (select count(*) from mine where day = days.day::date and event = 'disbursed')) order by days.day)
      from generate_series(from_date, to_date, interval '1 day') as days(day)), '[]'::jsonb),
    'lenders', coalesce((
      select jsonb_agg(jsonb_build_object('lender', lender, 'sent', sent, 'approved', approved, 'rejected', rejected) order by sent desc)
      from (select application_row.lender_name as lender,
              count(*) filter (where mine.event = 'application_submitted') as sent,
              count(*) filter (where mine.event = 'application_approved') as approved,
              count(*) filter (where mine.event = 'application_rejected') as rejected
            from mine join public.finance_applications application_row
              on application_row.id = (mine.metadata ->> 'application_id')::uuid
            group by application_row.lender_name) lender_rows), '[]'::jsonb),
    'people', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('user_id', people.id, 'name', people.full_name,
        'open_now', (select count(*) from public.finance_cases c where c.organization_id = organization
                     and c.assigned_user_id = people.id and c.deleted_at is null
                     and c.status not in ('DISBURSED', 'REJECTED', 'CANCELLED')),
        'applications_sent', (select count(*) from events where actor_id = people.id and event = 'application_submitted'),
        'approved', (select count(*) from events where actor_id = people.id and event = 'application_approved'),
        'disbursed', (select count(*) from events where actor_id = people.id and event = 'disbursed'),
        'disbursed_amount', (select coalesce(sum((metadata ->> 'amount')::numeric), 0) from events
                             where actor_id = people.id and event = 'disbursed')) order by people.full_name)
      from public.profiles people
      where people.id in (select p from unnest(branch_ids) b, lateral app_private.finance_desk_users(organization, b) p)
    ), '[]'::jsonb) end
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_finance_performance(date, date, uuid, text) from public, anon;
grant execute on function public.get_finance_performance(date, date, uuid, text) to authenticated;

-- ------------------------------------------------------------------ Activity Log (Finance Manager)
create or replace function public.get_finance_activity_log(
  target_area text default 'ALL',
  target_actor uuid default null,
  target_from_date date default null,
  target_to_date date default null,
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
  organization uuid := app_private.finance_actor_org('finance.view');
  branch_ids uuid[] := app_private.finance_branch_ids(organization);
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  result jsonb;
begin
  if not app_private.is_finance_lead(organization) then
    raise exception using errcode = '42501', message = 'FINANCE_LEAD_REQUIRED';
  end if;
  if target_area not in ('ALL', 'CASES', 'DOCUMENTS', 'LENDERS', 'MONEY')
     or page_number < 1 or page_size not in (25, 50, 100) or char_length(coalesce(search_value, '')) > 120
     or (target_from_date is not null and target_to_date is not null and target_from_date > target_to_date) then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_QUERY';
  end if;
  with rows as materialized (
    select log_row.id, log_row.action, log_row.created_at, log_row.metadata, log_row.resource_type,
      log_row.resource_id, actor_row.full_name as actor_name, log_row.actor_id,
      case_row.id as case_id, booking_row.booking_number, customer_row.full_name as customer_name,
      case
        when log_row.action like 'finance_case.document%' then 'DOCUMENTS'
        when log_row.action like 'finance_lender%' or log_row.action like 'finance_document_type%' then 'LENDERS'
        when log_row.action in ('finance_case.disbursed', 'finance_case.do_received', 'finance_case.payout_recorded') then 'MONEY'
        else 'CASES' end as area
    from public.audit_logs log_row
    left join public.profiles actor_row on actor_row.id = log_row.actor_id
    left join public.finance_cases case_row
      on log_row.resource_type = 'finance_case' and case_row.id::text = log_row.resource_id
    left join public.bookings booking_row on booking_row.id = case_row.booking_id
    left join public.customers customer_row on customer_row.id = case_row.customer_id
    where log_row.organization_id = organization
      and (log_row.action like 'finance\_case.%' or log_row.action like 'finance\_lender.%'
           or log_row.action like 'finance\_document\_type.%')
      and (case_row.id is null or case_row.branch_id = any(branch_ids))
      and (target_actor is null or log_row.actor_id = target_actor)
      and (target_from_date is null or (log_row.created_at at time zone 'Asia/Kolkata')::date >= target_from_date)
      and (target_to_date is null or (log_row.created_at at time zone 'Asia/Kolkata')::date <= target_to_date)
      and (search_value is null or booking_row.booking_number ilike '%' || search_value || '%'
           or customer_row.full_name ilike '%' || search_value || '%' or log_row.action ilike '%' || search_value || '%')
  ), filtered as (
    select * from rows where target_area = 'ALL' or area = target_area
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'area_counts', (select coalesce(jsonb_object_agg(area, total), '{}'::jsonb)
                    from (select area, count(*) as total from rows group by area) counts),
    'people', coalesce((select jsonb_agg(distinct jsonb_build_object('id', actor_id, 'name', actor_name))
                        from rows where actor_id is not null), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('id', page.id, 'action', page.action, 'area', page.area,
        'created_at', page.created_at, 'actor_name', page.actor_name, 'case_id', page.case_id,
        'case_number', case when page.booking_number is not null then 'FIN-' || page.booking_number end,
        'customer_name', page.customer_name,
        'metadata', page.metadata - 'payout' - 'expected' - 'received') order by page.created_at desc, page.id desc)
      from (select * from filtered order by created_at desc, id desc
            limit page_size offset (page_number - 1) * page_size) page), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_finance_activity_log(text, uuid, date, date, text, integer, integer) from public, anon;
grant execute on function public.get_finance_activity_log(text, uuid, date, date, text, integer, integer) to authenticated;

-- ------------------------------------------------------------------ Sales side: finance on a booking
-- For anyone who can see the booking (its Sales Consultant, their managers) or works Finance in its
-- branch. Read-only apart from document upload; payout is never included.
create or replace function public.get_booking_finance(target_booking_id uuid default null, target_customer_id uuid default null)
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
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_QUERY';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', case_row.id, 'case_number', 'FIN-' || booking_row.booking_number,
      'booking_id', booking_row.id, 'booking_number', booking_row.booking_number,
      'status', case_row.status, 'finance_cleared', case_row.status in ('DO_RECEIVED', 'DISBURSED'),
      'assigned_user_name', (select full_name from public.profiles where id = case_row.assigned_user_id),
      'lenders', (select string_agg(a.lender_name || ' — ' || initcap(replace(a.status, '_', ' ')), ', ' order by a.submitted_at)
                  from public.finance_applications a where a.finance_case_id = case_row.id and a.status <> 'WITHDRAWN'),
      'chosen_lender', (select a.lender_name from public.finance_applications a where a.id = case_row.chosen_application_id),
      'open_query', (select a.lender_name || ': ' || a.query_text from public.finance_applications a
                     where a.finance_case_id = case_row.id and a.status = 'QUERY_RAISED' order by a.query_raised_at desc limit 1),
      'loan_amount', coalesce(case_row.loan_amount, case_row.approved_amount), 'emi', case_row.emi,
      'tenure_months', case_row.tenure_months, 'interest_rate', case_row.interest_rate,
      'do_number', case_row.do_number, 'disbursed_amount', case_row.disbursed_amount,
      'close_reason', case_row.close_reason, 'updated_at', case_row.updated_at,
      'can_upload', app_private.can_attach_finance_document(case_row)
                    and case_row.status not in ('DISBURSED', 'REJECTED', 'CANCELLED'),
      'documents', coalesce((
        select jsonb_agg(jsonb_build_object('id', d.id, 'document_type', d.document_type,
          'applicant_role', d.applicant_role, 'required', d.required, 'status', d.status, 'version', d.version,
          'reject_reason', d.reject_reason) order by d.applicant_role, d.sort_order, d.document_type)
        from public.finance_case_documents d where d.finance_case_id = case_row.id and d.superseded_at is null), '[]'::jsonb))
      order by case_row.created_at desc)
    from public.finance_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id and booking_row.deleted_at is null
    where case_row.organization_id = organization and case_row.deleted_at is null
      and (target_booking_id is null or case_row.booking_id = target_booking_id)
      and (target_customer_id is null or case_row.customer_id = target_customer_id)
      and (
        (app_private.has_permission(organization, 'booking.view')
         and app_private.can_access_record(organization, booking_row.branch_id, booking_row.team_id, booking_row.assigned_user_id))
        or (app_private.has_permission(organization, 'finance.view')
            and app_private.can_access_branch(organization, case_row.branch_id)))
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_booking_finance(uuid, uuid) from public, anon;
grant execute on function public.get_booking_finance(uuid, uuid) to authenticated;
