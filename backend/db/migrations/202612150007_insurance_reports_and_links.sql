-- Insurance desk, part 4 (owner plan 2026-12-15):
--   * Insurance Executives may export reports (Reports is on their menu).
--   * The booking's Sales Consultant may upload (and open) KYC files on its insurance case; only
--     the Insurance desk changes the case.
--   * The old generic operations desk no longer creates or changes Insurance cases.
--   * A customer's own policy (OWN_POLICY) counts as done wherever POLICY_ISSUED did, and the new
--     PROPOSAL_SUBMITTED stage is a valid status for the shared readers.
--   * RTO and Delivery lists show whether the car is insured (flag only; they block on it later).
--   * Seven Insurance reports in the existing export pipeline; Payout is for the Insurance Manager.
--   * Renewal actions, My Performance, and the insurance card the Sales side shows on a booking.
-- Every patch reads the live definition and must match its anchor once, or the migration stops.

-- ------------------------------------------------------------------ executive may export
do $patch$
declare
  definition text := pg_get_functiondef('app_private.operations_executive_permissions(text)'::regprocedure);
  old_text text := $o$when 'insurance_executive' then array['insurance.view', 'insurance.manage']$o$;
  new_text text := $n$when 'insurance_executive' then array['insurance.view', 'insurance.manage', 'report.view', 'report.export']$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'operations_executive_permissions insurance anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.role_permissions (role_id, permission_id)
select role_row.id, permission_row.id
from public.roles role_row
cross join public.permissions permission_row
where role_row.role_key = 'insurance_executive' and role_row.system_role
  and permission_row.permission_key in ('report.view', 'report.export')
on conflict do nothing;
select set_config('request.jwt.claims', '', true);

-- ------------------------------------------------------------------ Sales may upload KYC
do $patch$
declare
  definition text := pg_get_functiondef('public.authorize_object_action(uuid,uuid,text,uuid,text)'::regprocedure);
  old_text text := $o$    when 'insurance_case' then exists (
      select 1 from public.insurance_cases resource_row
      where resource_row.id = target_resource_id
        and resource_row.organization_id = target_organization_id
        and (target_branch_id is null or resource_row.branch_id = target_branch_id)
        and app_private.can_access_record(resource_row.organization_id, resource_row.branch_id, null, resource_row.assigned_user_id)
    )$o$;
  new_text text := $n$    when 'insurance_case' then exists (
      select 1 from public.insurance_cases resource_row
      where resource_row.id = target_resource_id
        and resource_row.organization_id = target_organization_id
        and (target_branch_id is null or resource_row.branch_id = target_branch_id)
        and (app_private.can_access_record(resource_row.organization_id, resource_row.branch_id, null, resource_row.assigned_user_id)
          -- The booking's Sales Consultant (insurance plan 2026-12-15).
          or exists (
            select 1 from public.bookings booking_row
            where booking_row.id = resource_row.booking_id and booking_row.deleted_at is null
              and app_private.has_permission(resource_row.organization_id, 'booking.view')
              and app_private.can_access_record(resource_row.organization_id, booking_row.branch_id,
                booking_row.team_id, booking_row.assigned_user_id)))
    )$n$;
begin
  if position('The booking''s Sales Consultant (insurance plan' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'authorize_object_action insurance_case anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ generic desk: not for Insurance
do $patch$
declare
  target regprocedure;
  definition text;
  guard text := E'\nbegin\n  if upper(btrim(coalesce(target_department, \'\'))) = \'INSURANCE\' then\n'
    || E'    raise exception using errcode = \'42501\', message = \'USE_INSURANCE_DESK\';\n  end if;\n';
begin
  foreach target in array array[
    'public.update_operational_case(text,uuid,bigint,text,jsonb,text,uuid)'::regprocedure,
    'public.create_operational_case(text,uuid,uuid,uuid,text,timestamp with time zone,text,uuid)'::regprocedure]
  loop
    definition := pg_get_functiondef(target);
    if position('USE_INSURANCE_DESK' in definition) > 0 then
      continue;
    end if;
    if array_length(string_to_array(definition, E'\nbegin\n'), 1) <> 2 then
      raise exception '% begin anchor not found once', target;
    end if;
    execute replace(definition, E'\nbegin\n', guard);
  end loop;
end;
$patch$;

-- ------------------------------------------------------------------ OWN_POLICY counts as done
do $patch$
declare
  target regprocedure;
  edits text[][];
  edit text[];
  definition text;
begin
  for target, edits in
    select * from (values
      ('app_private.operational_case_status_valid(text,text)'::regprocedure, array[array[
        $o$'QUOTE_PENDING', 'QUOTE_SHARED', 'CUSTOMER_ACCEPTED', 'POLICY_ISSUED', 'CANCELLED'$o$,
        $n$'QUOTE_PENDING', 'QUOTE_SHARED', 'CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED', 'POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED'$n$]]),
      ('app_private.operational_case_terminal(text,text)'::regprocedure, array[array[
        $o$when 'INSURANCE' then upper(target_status) in ('POLICY_ISSUED', 'CANCELLED')$o$,
        $n$when 'INSURANCE' then upper(target_status) in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')$n$]]),
      ('public.get_business_operations_overview()'::regprocedure, array[
        array[$o$'closed_statuses', to_jsonb(array['DISBURSED', 'POLICY_ISSUED', 'REGISTERED',$o$,
              $n$'closed_statuses', to_jsonb(array['DISBURSED', 'POLICY_ISSUED', 'OWN_POLICY', 'REGISTERED',$n$],
        array[$o$where case_rows.status not in ('DISBURSED', 'POLICY_ISSUED', 'REGISTERED',$o$,
              $n$where case_rows.status not in ('DISBURSED', 'POLICY_ISSUED', 'OWN_POLICY', 'REGISTERED',$n$]]),
      ('app_private.report_email_payload(uuid,uuid,text,text,date,date)'::regprocedure, array[array[
        $o$done_sql := $q$status = 'POLICY_ISSUED'$q$;
        done_at_sql := 'updated_at'; open_sql := $q$status not in ('POLICY_ISSUED', 'CANCELLED')$q$;$o$,
        $n$done_sql := $q$status in ('POLICY_ISSUED', 'OWN_POLICY')$q$;
        done_at_sql := 'coalesce(issued_at, updated_at)'; open_sql := $q$status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')$q$;$n$]])
    ) as patches(target, edits)
  loop
    definition := pg_get_functiondef(target);
    if position('OWN_POLICY' in definition) > 0 then
      continue;
    end if;
    foreach edit slice 1 in array edits loop
      if array_length(string_to_array(definition, edit[1]), 1) <> 2 then
        raise exception '% anchor not found once: %', target, left(edit[1], 60);
      end if;
      definition := replace(definition, edit[1], edit[2]);
    end loop;
    execute definition;
  end loop;
end;
$patch$;

-- ------------------------------------------------------------------ RTO and Delivery see "insured"
do $patch$
declare
  definition text := pg_get_functiondef('public.get_operational_case_workspace_page(text,text,text,date,date,integer,integer,text,text)'::regprocedure);
  edits text[][] := array[
    array[$o$          'registration_number', rto_row.registration_number,$o$,
          $n$          'insured', app_private.booking_insured(page_row.booking_id),
          'registration_number', rto_row.registration_number,$n$],
    array[$o$          'scheduled_at', delivery_row.scheduled_at,$o$,
          $n$          'insured', app_private.booking_insured(page_row.booking_id),
          'scheduled_at', delivery_row.scheduled_at,$n$]];
  edit text[];
begin
  if position('booking_insured' in definition) > 0 then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if array_length(string_to_array(definition, edit[1]), 1) <> 2 then
      raise exception 'get_operational_case_workspace_page anchor not found once: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  execute definition;
end;
$patch$;

-- ------------------------------------------------------------------ reports
--   INSURANCE_REGISTER          every case in the period: insurer, premium, KYC, stage
--   INSURANCE_INSURERS          per insurer: quotes, chosen, policies, premium, win rate, days to issue
--   INSURANCE_POLICIES          policies issued in the period with premium split, IDV and add-ons
--   INSURANCE_PENDING_DELIVERY  open cases with delivery in the next 7 days or past, not insured
--   INSURANCE_RENEWALS          renewals due or decided in the period
--   INSURANCE_TEAM              each Insurance person's work in the period
--   INSURANCE_PAYOUT            payout expected and received per policy (Insurance Manager only)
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
  'INSURANCE_RENEWALS', 'INSURANCE_TEAM', 'INSURANCE_PAYOUT'));

do $patch$
declare
  definition text := pg_get_functiondef('app_private.admin_report_permission(text)'::regprocedure);
  old_text text := $o$    when 'FINANCE_PAYOUT' then array['finance.view']$o$;
  new_text text := $n$    when 'FINANCE_PAYOUT' then array['finance.view']
    when 'INSURANCE_REGISTER' then array['insurance.view']
    when 'INSURANCE_INSURERS' then array['insurance.view']
    when 'INSURANCE_POLICIES' then array['insurance.view']
    when 'INSURANCE_PENDING_DELIVERY' then array['insurance.view']
    when 'INSURANCE_RENEWALS' then array['insurance.view']
    when 'INSURANCE_TEAM' then array['insurance.view']
    when 'INSURANCE_PAYOUT' then array['insurance.view']$n$;
begin
  if position('INSURANCE_REGISTER' in definition) > 0 then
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
    array[$o$      'FINANCE_TEAM', 'FINANCE_PAYOUT') then$o$,
          $n$      'FINANCE_TEAM', 'FINANCE_PAYOUT',
      'INSURANCE_REGISTER', 'INSURANCE_INSURERS', 'INSURANCE_POLICIES', 'INSURANCE_PENDING_DELIVERY',
      'INSURANCE_RENEWALS', 'INSURANCE_TEAM', 'INSURANCE_PAYOUT') then$n$],
    array[$o$ and normalized_key not like 'FINANCE\_%' then$o$,
          $n$ and normalized_key not like 'FINANCE\_%' and normalized_key not like 'INSURANCE\_%' then$n$],
    array[$o$  if normalized_key = 'FINANCE_PAYOUT' and not app_private.is_finance_lead(current_organization_id) then$o$,
          $n$  if normalized_key = 'INSURANCE_PAYOUT' and not app_private.is_insurance_lead(current_organization_id) then
    raise exception using errcode = '42501', message = 'REPORT_EXPORT_PERMISSION_REQUIRED';
  end if;
  if normalized_key = 'FINANCE_PAYOUT' and not app_private.is_finance_lead(current_organization_id) then$n$]];
  edit text[];
begin
  if position('INSURANCE_PAYOUT' in definition) > 0 then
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

create or replace function app_private.insurance_report_rows(export_row public.report_exports)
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
  when 'INSURANCE_REGISTER' then
    select coalesce(jsonb_agg(item order by item ->> 'opened' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'INS-' || booking_row.booking_number, 'booking', booking_row.booking_number,
        'opened', (case_row.created_at at time zone 'Asia/Kolkata')::date, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'buyer', initcap(lower(case_row.buyer_type)), 'own_policy', case when case_row.own_policy then 'Yes' else 'No' end,
        'quotes', (select count(*) from public.insurance_quotes q where q.insurance_case_id = case_row.id and q.status <> 'WITHDRAWN'),
        'insurer', case_row.insurer, 'premium', coalesce(case_row.total_premium, case_row.quoted_premium),
        'documents', (select count(*) filter (where d.status in ('RECEIVED', 'VERIFIED')) || '/' || count(*)
                      from public.insurance_case_documents d where d.insurance_case_id = case_row.id
                        and d.superseded_at is null and d.required),
        'stage', initcap(replace(lower(case_row.status), '_', ' ')), 'policy_number', case_row.policy_number,
        'assigned_to', profile_row.full_name, 'expected_delivery', booking_row.expected_delivery_date,
        'close_reason', case_row.close_reason) as item
      from public.insurance_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.profiles profile_row on profile_row.id = case_row.assigned_user_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(branch_ids)
        and (case_row.created_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  when 'INSURANCE_INSURERS' then
    select coalesce(jsonb_agg(item order by (item ->> 'quotes')::int desc), '[]'::jsonb) into result from (
      select jsonb_build_object('insurer', quote_row.insurer_name, 'quotes', count(*),
        'cases_quoted', count(distinct quote_row.insurance_case_id),
        'chosen', count(*) filter (where quote_row.status = 'CHOSEN'),
        'win_rate_percent', round(count(*) filter (where quote_row.status = 'CHOSEN') * 100.0
                                  / nullif(count(distinct quote_row.insurance_case_id), 0), 1),
        'policies', count(*) filter (where quote_row.status = 'CHOSEN' and case_row.status = 'POLICY_ISSUED'),
        'premium_issued', coalesce(sum(case_row.total_premium) filter (where quote_row.status = 'CHOSEN' and case_row.status = 'POLICY_ISSUED'), 0),
        'avg_quote', round(avg(quote_row.total_premium), 0),
        'avg_days_to_issue', round(avg(extract(epoch from case_row.issued_at - case_row.created_at) / 86400)
                                   filter (where quote_row.status = 'CHOSEN' and case_row.status = 'POLICY_ISSUED')::numeric, 1)) as item
      from public.insurance_quotes quote_row
      join public.insurance_cases case_row on case_row.id = quote_row.insurance_case_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(branch_ids)
        and (quote_row.created_at at time zone 'Asia/Kolkata')::date between from_date and to_date
      group by quote_row.insurer_name) rows;
  when 'INSURANCE_POLICIES' then
    select coalesce(jsonb_agg(item order by item ->> 'issued_on' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'INS-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'insurer', case_row.insurer, 'policy_number', case_row.policy_number,
        'issued_on', (coalesce(case_row.issued_at, case_row.updated_at) at time zone 'Asia/Kolkata')::date,
        'policy_start', case_row.policy_start, 'od_end', case_row.od_end, 'tp_end', case_row.tp_end,
        'idv', case_row.idv, 'od_premium', case_row.od_premium, 'tp_premium', case_row.tp_premium,
        'pa_premium', case_row.pa_premium, 'addon_premium', case_row.addon_premium, 'gst', case_row.gst_amount,
        'total_premium', coalesce(case_row.total_premium, case_row.quoted_premium),
        'add_ons', (select string_agg(option_row.name, ', ' order by option_row.sort_order)
                    from public.insurance_cover_options option_row
                    where option_row.organization_id = organization and option_row.kind = 'ADDON'
                      and option_row.code = any(case_row.covers)),
        'loan_bank_on_policy', case when case_row.hypothecation_on_policy then coalesce(case_row.hypothecation_bank, 'Yes') else 'No' end,
        'handled_by', profile_row.full_name) as item
      from public.insurance_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.profiles profile_row on profile_row.id = case_row.assigned_user_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(branch_ids) and case_row.status = 'POLICY_ISSUED'
        and (coalesce(case_row.issued_at, case_row.updated_at) at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  when 'INSURANCE_PENDING_DELIVERY' then
    select coalesce(jsonb_agg(item order by item ->> 'expected_delivery'), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'INS-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone,
        'expected_delivery', booking_row.expected_delivery_date,
        'days_left', booking_row.expected_delivery_date - current_date,
        'stage', initcap(replace(lower(case_row.status), '_', ' ')), 'insurer', case_row.insurer,
        'missing_documents', (select string_agg(d.document_type, ', ' order by d.sort_order)
                              from public.insurance_case_documents d where d.insurance_case_id = case_row.id
                                and d.superseded_at is null and d.required and d.status in ('MISSING', 'REJECTED')),
        'assigned_to', profile_row.full_name) as item
      from public.insurance_cases case_row
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.profiles profile_row on profile_row.id = case_row.assigned_user_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(branch_ids)
        and case_row.status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')
        and booking_row.expected_delivery_date is not null and booking_row.expected_delivery_date <= current_date + 7
      limit 10000) rows;
  when 'INSURANCE_RENEWALS' then
    select coalesce(jsonb_agg(item order by item ->> 'due_date'), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'INS-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'phone', customer_row.primary_phone, 'due_date', renewal_row.due_date,
        'status', initcap(lower(renewal_row.status)), 'current_insurer', case_row.insurer,
        'last_premium', coalesce(case_row.total_premium, case_row.quoted_premium),
        'renewed_insurer', renewal_row.renewed_insurer, 'renewed_policy', renewal_row.renewed_policy_number,
        'renewed_premium', renewal_row.renewed_premium, 'lost_reason', renewal_row.lost_reason,
        'owner', profile_row.full_name) as item
      from public.insurance_renewals renewal_row
      join public.insurance_cases case_row on case_row.id = renewal_row.insurance_case_id
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      left join public.profiles profile_row on profile_row.id = case_row.assigned_user_id
      where renewal_row.organization_id = organization and case_row.branch_id = any(branch_ids)
        and (renewal_row.due_date between from_date and to_date
             or (renewal_row.renewed_at at time zone 'Asia/Kolkata')::date between from_date and to_date)
      limit 10000) rows;
  when 'INSURANCE_TEAM' then
    select coalesce(jsonb_agg(item order by item ->> 'person'), '[]'::jsonb) into result from (
      select jsonb_build_object('person', profile_row.full_name,
        'open_now', (select count(*) from public.insurance_cases c where c.organization_id = organization
                     and c.assigned_user_id = profile_row.id and c.deleted_at is null and c.branch_id = any(branch_ids)
                     and c.status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')),
        'taken', count(*) filter (where event_row.event = 'taken'),
        'quotes_added', count(*) filter (where event_row.event = 'quote_added'),
        'quotes_shared', count(*) filter (where event_row.event = 'customer_quotes_sent'),
        'proposals', count(*) filter (where event_row.event = 'proposal_submitted'),
        'policies_issued', count(*) filter (where event_row.event = 'policy_issued'),
        'own_policies_checked', count(*) filter (where event_row.event = 'own_policy_verified'),
        'endorsements_done', count(*) filter (where event_row.event = 'endorsement_done'),
        'renewals_won', (select count(*) from public.insurance_renewals r where r.organization_id = organization
                         and r.actor_id = profile_row.id and r.status = 'RENEWED'
                         and (r.renewed_at at time zone 'Asia/Kolkata')::date between from_date and to_date)) as item
      from public.profiles profile_row
      left join public.insurance_case_events event_row
        on event_row.actor_id = profile_row.id and event_row.organization_id = organization
       and (event_row.created_at at time zone 'Asia/Kolkata')::date between from_date and to_date
       and exists (select 1 from public.insurance_cases c where c.id = event_row.insurance_case_id and c.branch_id = any(branch_ids))
      where profile_row.id in (select person from unnest(branch_ids) b,
                                 lateral app_private.insurance_desk_users(organization, b) person)
      group by profile_row.id, profile_row.full_name) rows;
  when 'INSURANCE_PAYOUT' then
    if not app_private.insurance_user_is_lead(organization, export_row.requested_by) then
      return '[]'::jsonb;
    end if;
    select coalesce(jsonb_agg(item order by item ->> 'issued_on' desc nulls last), '[]'::jsonb) into result from (
      select jsonb_build_object('case', 'INS-' || booking_row.booking_number, 'branch', branch_row.name,
        'customer', customer_row.full_name, 'insurer', case_row.insurer, 'policy_number', case_row.policy_number,
        'issued_on', (coalesce(case_row.issued_at, case_row.updated_at) at time zone 'Asia/Kolkata')::date,
        'od_premium', case_row.od_premium, 'total_premium', case_row.total_premium,
        'payout_percent', payout_row.payout_percent, 'payout_expected', payout_row.payout_expected,
        'payout_received', payout_row.payout_received, 'received_on', payout_row.payout_received_at,
        'payout_due', greatest(coalesce(payout_row.payout_expected, 0) - coalesce(payout_row.payout_received, 0), 0),
        'reference', payout_row.payout_reference) as item
      from public.insurance_cases case_row
      join public.insurance_case_payouts payout_row on payout_row.insurance_case_id = case_row.id
      join public.bookings booking_row on booking_row.id = case_row.booking_id
      join public.customers customer_row on customer_row.id = case_row.customer_id
      join public.branches branch_row on branch_row.id = case_row.branch_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(branch_ids) and case_row.status = 'POLICY_ISSUED'
        and (coalesce(case_row.issued_at, case_row.updated_at) at time zone 'Asia/Kolkata')::date between from_date and to_date
      limit 10000) rows;
  else
    result := '[]'::jsonb;
  end case;
  return result;
end;
$$;
revoke all on function app_private.insurance_report_rows(public.report_exports) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_report_export_payload(uuid)'::regprocedure);
  old_text text := $o$  elsif export_row.report_key like 'FINANCE\_%' then$o$;
  new_text text := $n$  elsif export_row.report_key like 'INSURANCE\_%' then
    result := app_private.insurance_report_rows(export_row);
  elsif export_row.report_key like 'FINANCE\_%' then$n$;
begin
  if position('insurance_report_rows' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_report_export_payload anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ renewals
-- CONTACT / QUOTE / RENEWED / LOST / FOLLOWUP / REOPEN on one renewal. Renewed rolls the car's
-- own-damage end forward, so the next year's renewal appears when it falls due.
create or replace function public.update_insurance_renewal(
  target_renewal_id uuid, expected_version bigint, target_action text, target_details jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.manage');
  renewal_row public.insurance_renewals%rowtype;
  case_row public.insurance_cases%rowtype;
  details jsonb := coalesce(target_details, '{}'::jsonb);
  note text := nullif(btrim(coalesce(details ->> 'note', '')), '');
begin
  if target_action not in ('CONTACT', 'QUOTE', 'RENEWED', 'LOST', 'FOLLOWUP', 'REOPEN')
     or char_length(coalesce(note, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_RENEWAL';
  end if;
  select * into renewal_row from public.insurance_renewals
  where id = target_renewal_id and organization_id = organization for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'INSURANCE_RENEWAL_NOT_FOUND';
  end if;
  if renewal_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'INSURANCE_RENEWAL_VERSION_CONFLICT';
  end if;
  select * into case_row from public.insurance_cases where id = renewal_row.insurance_case_id for update;
  if case_row.deleted_at is not null or not app_private.can_access_branch(organization, case_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'INSURANCE_RENEWAL_NOT_FOUND';
  end if;
  -- The case's owner works its renewal; an unowned one is open to the desk; managers anything.
  if not app_private.is_insurance_lead(organization) and case_row.assigned_user_id is not null
     and case_row.assigned_user_id <> auth.uid() then
    raise exception using errcode = '42501', message = 'INSURANCE_CASE_NOT_YOURS';
  end if;
  if target_action = 'REOPEN' then
    if renewal_row.status not in ('RENEWED', 'LOST') or not app_private.is_insurance_lead(organization) then
      raise exception using errcode = '23514', message = 'INSURANCE_RENEWAL_NOT_CLOSED';
    end if;
  elsif renewal_row.status in ('RENEWED', 'LOST') then
    raise exception using errcode = '23514', message = 'INSURANCE_RENEWAL_CLOSED';
  end if;

  begin
    if target_action = 'CONTACT' then
      update public.insurance_renewals set status = case when status = 'DUE' then 'CONTACTED' else status end,
        contacted_at = now(), followup_note = coalesce(note, followup_note)
      where id = renewal_row.id;
    elsif target_action = 'QUOTE' then
      if char_length(btrim(coalesce(details ->> 'quoted_insurer', ''))) < 2 or (details ->> 'quoted_premium') is null then
        raise exception using errcode = '22023', message = 'INVALID_INSURANCE_RENEWAL';
      end if;
      update public.insurance_renewals set status = 'QUOTED', contacted_at = coalesce(contacted_at, now()),
        quoted_insurer = btrim(details ->> 'quoted_insurer'), quoted_premium = (details ->> 'quoted_premium')::numeric
      where id = renewal_row.id;
    elsif target_action = 'RENEWED' then
      if char_length(btrim(coalesce(details ->> 'renewed_insurer', ''))) < 2
         or char_length(btrim(coalesce(details ->> 'renewed_policy_number', ''))) < 2
         or (details ->> 'renewed_premium') is null then
        raise exception using errcode = '22023', message = 'INVALID_INSURANCE_RENEWAL';
      end if;
      update public.insurance_renewals set status = 'RENEWED', renewed_insurer = btrim(details ->> 'renewed_insurer'),
        renewed_policy_number = btrim(details ->> 'renewed_policy_number'),
        renewed_premium = (details ->> 'renewed_premium')::numeric,
        renewed_od_end = coalesce((nullif(details ->> 'renewed_od_end', ''))::date,
                                  (renewal_row.due_date + interval '1 year')::date),
        renewed_at = now(), next_followup_at = null
      where id = renewal_row.id
      returning * into renewal_row;
      update public.insurance_cases set od_end = renewal_row.renewed_od_end, updated_at = now()
      where id = case_row.id and od_end = renewal_row.due_date;
    elsif target_action = 'LOST' then
      if note is null or char_length(note) < 3 then
        raise exception using errcode = '22023', message = 'INSURANCE_REASON_REQUIRED';
      end if;
      update public.insurance_renewals set status = 'LOST', lost_reason = note, next_followup_at = null
      where id = renewal_row.id;
    elsif target_action = 'FOLLOWUP' then
      if (nullif(details ->> 'followup_at', ''))::timestamptz < now() - interval '1 day'
         or (nullif(details ->> 'followup_at', ''))::timestamptz > now() + interval '180 days' then
        raise exception using errcode = '22023', message = 'INVALID_INSURANCE_FOLLOWUP';
      end if;
      update public.insurance_renewals set next_followup_at = (nullif(details ->> 'followup_at', ''))::timestamptz,
        followup_note = note
      where id = renewal_row.id;
    else
      update public.insurance_renewals set status = case when quoted_premium is not null then 'QUOTED'
                                                         when contacted_at is not null then 'CONTACTED' else 'DUE' end,
        lost_reason = null, renewed_insurer = null, renewed_policy_number = null, renewed_premium = null,
        renewed_od_end = null, renewed_at = null
      where id = renewal_row.id;
    end if;
  exception
    when check_violation or invalid_text_representation or numeric_value_out_of_range or datetime_field_overflow then
      raise exception using errcode = '22023', message = 'INVALID_INSURANCE_RENEWAL';
  end;
  update public.insurance_renewals set actor_id = auth.uid(), version = version + 1, updated_at = now()
  where id = renewal_row.id;
  perform app_private.log_insurance_event(case_row, 'renewal_' || lower(target_action), case_row.status, case_row.status,
    coalesce(note, details ->> 'renewed_policy_number', details ->> 'quoted_insurer'),
    jsonb_build_object('renewal_id', renewal_row.id, 'due_date', renewal_row.due_date) || details);
  perform app_private.insurance_audit(case_row, 'renewal_' || lower(target_action),
    jsonb_build_object('renewal_id', renewal_row.id) || details);
  if target_action = 'RENEWED' then
    perform app_private.insurance_customer_step(case_row, 'RENEWED', 'Insurance renewed',
      btrim(details ->> 'renewed_insurer') || ' policy ' || btrim(details ->> 'renewed_policy_number') || ' renewed.', false);
  end if;
  return jsonb_build_object('id', renewal_row.id,
    'status', (select status from public.insurance_renewals where id = renewal_row.id),
    'version', (select version from public.insurance_renewals where id = renewal_row.id));
end;
$$;
revoke all on function public.update_insurance_renewal(uuid, bigint, text, jsonb) from public, anon;
grant execute on function public.update_insurance_renewal(uuid, bigint, text, jsonb) to authenticated;

-- ------------------------------------------------------------------ My Performance
create or replace function public.get_insurance_performance(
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
  organization uuid := app_private.insurance_actor_org('insurance.view');
  lead boolean := app_private.is_insurance_lead(organization);
  person uuid := coalesce(target_user_id, auth.uid());
  branch_ids uuid[] := app_private.insurance_branch_ids(organization);
  from_date date;
  to_date date;
  result jsonb;
begin
  if person <> auth.uid() and not lead then
    raise exception using errcode = '42501', message = 'INSURANCE_LEAD_REQUIRED';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  from_date := coalesce(target_from_date, date_trunc('month', now() at time zone target_timezone)::date);
  to_date := coalesce(target_to_date, (now() at time zone target_timezone)::date);
  if from_date > to_date or to_date - from_date > 400 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_PERIOD';
  end if;

  with events as materialized (
    select event_row.*, (event_row.created_at at time zone target_timezone)::date as day
    from public.insurance_case_events event_row
    join public.insurance_cases case_row on case_row.id = event_row.insurance_case_id
    where event_row.organization_id = organization and case_row.branch_id = any(branch_ids)
      and event_row.created_at >= from_date::timestamp at time zone target_timezone
      and event_row.created_at < (to_date + 1)::timestamp at time zone target_timezone
  ), mine as materialized (
    select * from events where actor_id = person
  ), my_issued as materialized (
    select case_row.*, booking_row.created_at as booked_at from public.insurance_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    where case_row.id in (select insurance_case_id from mine where event in ('policy_issued', 'own_policy_verified'))
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', from_date, 'to', to_date),
    'person', jsonb_build_object('id', person, 'name', (select full_name from public.profiles where id = person)),
    'is_lead', lead,
    'kpis', jsonb_build_object(
      'open_now', (select count(*) from public.insurance_cases c where c.organization_id = organization
                   and c.assigned_user_id = person and c.deleted_at is null and c.branch_id = any(branch_ids)
                   and c.status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')),
      'taken', (select count(*) from mine where event = 'taken'),
      'quotes_added', (select count(*) from mine where event = 'quote_added'),
      'quotes_shared', (select count(*) from mine where event = 'customer_quotes_sent'),
      'policies_issued', (select count(*) from mine where event = 'policy_issued'),
      'premium_issued', (select coalesce(sum(coalesce(total_premium, quoted_premium)), 0) from my_issued where status = 'POLICY_ISSUED'),
      'own_policies_checked', (select count(*) from mine where event = 'own_policy_verified'),
      'dealer_insured_percent', (select case when count(*) > 0
                                   then round(count(*) filter (where status = 'POLICY_ISSUED') * 100.0 / count(*), 1) end
                                 from my_issued where status in ('POLICY_ISSUED', 'OWN_POLICY')),
      'addon_take_up_percent', (select case when count(*) > 0
                                  then round(count(*) filter (where exists (
                                    select 1 from public.insurance_cover_options o
                                    where o.organization_id = organization and o.kind = 'ADDON' and o.code = any(my_issued.covers)))
                                    * 100.0 / count(*), 1) end
                                from my_issued where status = 'POLICY_ISSUED'),
      'avg_days_booking_to_policy', (select round(avg(extract(epoch from coalesce(issued_at, updated_at) - booked_at) / 86400)::numeric, 1)
                                     from my_issued),
      'renewals_won', (select count(*) from mine where event = 'renewal_renewed'),
      'renewals_lost', (select count(*) from mine where event = 'renewal_lost')),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', days.day::date,
        'quotes', (select count(*) from mine where day = days.day::date and event = 'quote_added'),
        'issued', (select count(*) from mine where day = days.day::date and event in ('policy_issued', 'own_policy_verified')),
        'renewed', (select count(*) from mine where day = days.day::date and event = 'renewal_renewed')) order by days.day)
      from generate_series(from_date, to_date, interval '1 day') as days(day)), '[]'::jsonb),
    'insurers', coalesce((
      select jsonb_agg(jsonb_build_object('insurer', insurer, 'policies', policies, 'premium', premium) order by policies desc)
      from (select coalesce(insurer, 'Not set') as insurer, count(*) as policies,
              coalesce(sum(coalesce(total_premium, quoted_premium)), 0) as premium
            from my_issued where status = 'POLICY_ISSUED' group by 1) insurer_rows), '[]'::jsonb),
    'people', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('user_id', people.id, 'name', people.full_name,
        'open_now', (select count(*) from public.insurance_cases c where c.organization_id = organization
                     and c.assigned_user_id = people.id and c.deleted_at is null and c.branch_id = any(branch_ids)
                     and c.status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')),
        'quotes_shared', (select count(*) from events where actor_id = people.id and event = 'customer_quotes_sent'),
        'policies_issued', (select count(*) from events where actor_id = people.id and event = 'policy_issued'),
        'own_policies_checked', (select count(*) from events where actor_id = people.id and event = 'own_policy_verified'),
        'renewals_won', (select count(*) from events where actor_id = people.id and event = 'renewal_renewed'))
        order by people.full_name)
      from public.profiles people
      where people.id in (select p from unnest(branch_ids) b, lateral app_private.insurance_desk_users(organization, b) p)
    ), '[]'::jsonb) end
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_insurance_performance(date, date, uuid, text) from public, anon;
grant execute on function public.get_insurance_performance(date, date, uuid, text) to authenticated;

-- ------------------------------------------------------------------ Sales side: insurance on a booking
-- For anyone who can see the booking (its Sales Consultant, their managers) or works Insurance in
-- its branch. Read-only apart from document upload; payout is never included.
create or replace function public.get_booking_insurance(target_booking_id uuid default null, target_customer_id uuid default null)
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
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_QUERY';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', case_row.id, 'branch_id', case_row.branch_id, 'case_number', 'INS-' || booking_row.booking_number,
      'booking_id', booking_row.id, 'booking_number', booking_row.booking_number,
      'status', case_row.status, 'insured', case_row.status in ('POLICY_ISSUED', 'OWN_POLICY'),
      'own_policy', case_row.own_policy,
      'assigned_user_name', (select full_name from public.profiles where id = case_row.assigned_user_id),
      'insurer', case when case_row.status in ('CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED', 'POLICY_ISSUED', 'OWN_POLICY')
                      then case_row.insurer end,
      'premium', coalesce(case_row.total_premium, case_row.quoted_premium),
      'quotes', (select count(*) from public.insurance_quotes q where q.insurance_case_id = case_row.id and q.status <> 'WITHDRAWN'),
      'policy_number', case_row.policy_number, 'od_end', case_row.od_end, 'tp_end', case_row.tp_end,
      'loan_bank_pending', app_private.insurance_hypothecation_pending(case_row),
      'close_reason', case_row.close_reason, 'updated_at', case_row.updated_at,
      'can_upload', app_private.can_attach_insurance_document(case_row) and case_row.status <> 'CANCELLED',
      'documents', coalesce((
        select jsonb_agg(jsonb_build_object('id', d.id, 'document_type', d.document_type,
          'doc_group', d.doc_group, 'required', d.required, 'status', d.status, 'version', d.version,
          'reject_reason', d.reject_reason) order by d.doc_group, d.sort_order, d.document_type)
        from public.insurance_case_documents d where d.insurance_case_id = case_row.id and d.superseded_at is null), '[]'::jsonb))
      order by case_row.created_at desc)
    from public.insurance_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id and booking_row.deleted_at is null
    where case_row.organization_id = organization and case_row.deleted_at is null
      and (target_booking_id is null or case_row.booking_id = target_booking_id)
      and (target_customer_id is null or case_row.customer_id = target_customer_id)
      and (
        (app_private.has_permission(organization, 'booking.view')
         and app_private.can_access_record(organization, booking_row.branch_id, booking_row.team_id, booking_row.assigned_user_id))
        or (app_private.has_permission(organization, 'insurance.view')
            and app_private.can_access_branch(organization, case_row.branch_id)))
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_booking_insurance(uuid, uuid) from public, anon;
grant execute on function public.get_booking_insurance(uuid, uuid) to authenticated;
