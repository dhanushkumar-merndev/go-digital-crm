-- RTO desk, part 3 (owner plan 2026-12-16): what the desk reads.
--   get_rto_case_page      RTO Cases list (tabs, KPIs, search, filters)
--   get_rto_case_detail    one case (Overview, Documents, Tax & fees, Vahan, Plate & RC, Timeline)
--   get_rto_assignees      people a case can be given to
--   get_rto_offices        RTO Offices page (offices with their numbers)
--   get_rto_settings       document checklist, tax and fee rates, validity settings
--   get_rto_dashboard      Dashboard
--   get_rto_plate_rc_page  Plates & RC page (batch queues)
-- The amount the customer paid for registration (and so collected vs paid) is only in what the
-- RTO Manager receives.

create or replace function app_private.rto_branch_ids(target_organization_id uuid)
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
revoke all on function app_private.rto_branch_ids(uuid) from public, anon, authenticated;

-- What still stops the application going on Vahan, in words. Empty when it can go.
create or replace function app_private.rto_submit_blockers(case_row public.rto_cases)
returns text[]
language sql
stable
security definer
set search_path = ''
as $$
  select array_remove(array[
    case when coalesce(app_private.insurance_booking_car(case_row.booking_id)->>'chassis_number', '') = ''
         then 'No car allocated yet (Inventory)' end,
    case when not app_private.booking_insured(case_row.booking_id) then 'Car not insured yet (Insurance)' end,
    case when exists (select 1 from public.rto_case_documents document_row
                      where document_row.rto_case_id = case_row.id and document_row.superseded_at is null
                        and document_row.required and document_row.status in ('MISSING', 'REJECTED'))
         then 'Documents missing or rejected' end,
    case when case_row.tax_paid_at is null then 'Road tax and fees not paid' end,
    case when case_row.rto_office_id is null then 'No RTO office chosen' end
  ], null);
$$;
revoke all on function app_private.rto_submit_blockers(public.rto_cases) from public, anon, authenticated;

-- Why a case needs someone now, in words; null when it does not.
create or replace function app_private.rto_case_attention(
  case_row public.rto_cases, expected_delivery date, docs_rejected integer, vahan_alert_days integer,
  plate_alert_days integer
)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when case_row.status in ('CANCELLED', 'COMPLETED') then null
    when case_row.status = 'QUERY_RAISED' then 'RTO raised a query'
    when docs_rejected > 0 then docs_rejected || case when docs_rejected = 1 then ' document' else ' documents' end || ' rejected'
    when case_row.status = 'TEMPORARY' and case_row.tr_valid_until < current_date then 'Temporary registration expired'
    when case_row.status = 'TEMPORARY' and case_row.tr_valid_until <= current_date + 7
      then 'Temporary registration ends ' || to_char(case_row.tr_valid_until, 'DD Mon')
    when case_row.status in ('DOCUMENTS', 'SUBMITTED') and expected_delivery is not null and expected_delivery <= current_date + 7 then
      case when expected_delivery < current_date then 'Delivery date passed, not registered'
           else 'Delivery on ' || to_char(expected_delivery, 'DD Mon') || ', not registered' end
    when case_row.status = 'SUBMITTED' and case_row.submitted_at < now() - make_interval(days => vahan_alert_days)
      then 'On Vahan for ' || greatest(1, extract(day from now() - case_row.submitted_at)::int) || ' days'
    when case_row.status in ('DOCUMENTS', 'SUBMITTED') and case_row.choice_valid_until is not null
         and case_row.choice_valid_until <= current_date + 7
      then 'Choice number allotment ends ' || to_char(case_row.choice_valid_until, 'DD Mon')
    when case_row.status = 'REGISTERED' and case_row.plate_fitted_at is null
         and case_row.registered_at < now() - make_interval(days => plate_alert_days) then 'Number plate not fitted'
    when case_row.status = 'REGISTERED' and case_row.plate_fitted_at is not null and case_row.plate_fitment_uploaded_at is null
         and case_row.plate_fitted_at < now() - interval '2 days' then 'Plate fitment not uploaded on Vahan'
    when case_row.status = 'REGISTERED' and case_row.rc_received_at is not null and case_row.rc_handed_at is null
         and case_row.rc_received_at < now() - interval '3 days' then 'RC card waiting to be handed over'
    when case_row.next_followup_at is not null and case_row.next_followup_at < now() then 'Follow-up overdue'
    when case_row.assigned_user_id is null then 'Not taken yet'
    when case_row.due_at is not null and case_row.due_at < now() and case_row.status in ('DOCUMENTS', 'SUBMITTED') then 'Overdue'
    else null
  end;
$$;
revoke all on function app_private.rto_case_attention(public.rto_cases, date, integer, integer, integer) from public, anon, authenticated;

-- Where the number plate and RC card are, in one word each, for lists.
create or replace function app_private.rto_plate_stage(case_row public.rto_cases)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when case_row.status not in ('REGISTERED', 'COMPLETED') then null
    when case_row.plate_fitment_uploaded_at is not null then 'UPLOADED'
    when case_row.plate_fitted_at is not null then 'FITTED'
    when case_row.plate_received_at is not null then 'RECEIVED'
    when case_row.plate_ordered_at is not null then 'ORDERED'
    else 'TO_ORDER' end;
$$;

create or replace function app_private.rto_rc_stage(case_row public.rto_cases)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when case_row.status not in ('REGISTERED', 'COMPLETED') then null
    when case_row.rc_handed_at is not null then 'HANDED'
    when case_row.rc_received_at is not null then 'RECEIVED'
    when case_row.rc_dispatched_at is not null then 'DISPATCHED'
    else 'AWAITED' end;
$$;

-- ------------------------------------------------------------------ case list
create or replace function public.get_rto_case_page(
  target_view text default 'ALL',
  target_branch_id uuid default null,
  target_office_id uuid default null,
  target_registration_type text default null,
  target_assignee uuid default null,
  target_search text default null,
  target_from_date date default null,
  target_to_date date default null,
  target_sort text default 'action:asc',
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
  organization uuid := app_private.rto_actor_org('rto.view');
  scope_branch_ids uuid[];
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  search_digits text;
  search_compact text;
  month_start timestamptz;
  alert_days integer;
  plate_days integer;
  result jsonb;
begin
  if target_view not in ('MINE', 'UNASSIGNED', 'ATTENTION', 'DOCUMENTS', 'READY', 'VAHAN', 'QUERY', 'TEMPORARY',
                         'REGISTERED', 'COMPLETED', 'CLOSED', 'OPEN', 'ALL')
     or target_sort not in ('action:asc', 'updated:desc', 'created:desc', 'created:asc', 'delivery:asc')
     or (target_registration_type is not null and target_registration_type not in ('PERMANENT', 'TEMPORARY', 'BH'))
     or page_number < 1 or page_size not in (25, 50, 100)
     or (target_from_date is not null and target_to_date is not null and target_from_date > target_to_date)
     or char_length(coalesce(search_value, '')) > 160 then
    raise exception using errcode = '22023', message = 'INVALID_RTO_QUERY';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  scope_branch_ids := app_private.rto_branch_ids(organization);
  if target_branch_id is not null then
    if not target_branch_id = any(scope_branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    scope_branch_ids := array[target_branch_id];
  end if;
  search_digits := regexp_replace(coalesce(search_value, ''), '\D', '', 'g');
  search_compact := upper(regexp_replace(coalesce(search_value, ''), '[\s\-.]', '', 'g'));
  month_start := date_trunc('month', now() at time zone target_timezone) at time zone target_timezone;
  select coalesce(max(s.vahan_alert_days), 3), coalesce(max(s.plate_alert_days), 7) into alert_days, plate_days
  from public.rto_settings s where s.organization_id = organization;

  with scoped as materialized (
    select case_row.*, booking_row.booking_number, booking_row.expected_delivery_date,
      booking_row.lead_id, booking_row.status as booking_status,
      booking_row.assigned_user_id as consultant_id, booking_row.variant_id,
      customer_row.full_name as customer_name, customer_row.primary_phone as customer_phone,
      office_row.code as office_code, office_row.name as office_name,
      docs.total as docs_total, docs.done as docs_done, docs.rejected as docs_rejected,
      app_private.booking_insured(case_row.booking_id) as insured,
      coalesce(app_private.insurance_booking_car(case_row.booking_id)->>'chassis_number', '') <> '' as car_allocated
    from public.rto_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    join public.customers customer_row on customer_row.id = case_row.customer_id
    left join public.rto_offices office_row on office_row.id = case_row.rto_office_id
    left join lateral (
      select count(*) filter (where document_row.required)::int as total,
        count(*) filter (where document_row.required and document_row.status in ('RECEIVED', 'VERIFIED'))::int as done,
        count(*) filter (where document_row.status = 'REJECTED')::int as rejected
      from public.rto_case_documents document_row
      where document_row.rto_case_id = case_row.id and document_row.superseded_at is null
    ) docs on true
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(scope_branch_ids)
  ), annotated as materialized (
    select scoped.*,
      app_private.rto_case_attention((select c from public.rto_cases c where c.id = scoped.id),
        scoped.expected_delivery_date, scoped.docs_rejected, alert_days, plate_days) as attention,
      (scoped.status = 'DOCUMENTS' and scoped.car_allocated and scoped.insured and scoped.docs_rejected = 0
        and scoped.docs_done >= scoped.docs_total and scoped.tax_paid_at is not null
        and scoped.rto_office_id is not null) as ready
    from scoped
  ), filtered as materialized (
    select annotated.* from annotated
    where (target_office_id is null or annotated.rto_office_id = target_office_id)
      and (target_registration_type is null or annotated.registration_type = target_registration_type)
      and (target_assignee is null or annotated.assigned_user_id = target_assignee)
      and (target_from_date is null or (annotated.created_at at time zone target_timezone)::date >= target_from_date)
      and (target_to_date is null or (annotated.created_at at time zone target_timezone)::date <= target_to_date)
      and (search_value is null
           or annotated.booking_number ilike '%' || search_value || '%'
           or annotated.customer_name ilike '%' || search_value || '%'
           or (char_length(search_digits) >= 4 and annotated.customer_phone ilike '%' || search_digits || '%')
           or upper(replace(coalesce(annotated.registration_number, ''), ' ', '')) like '%' || search_compact || '%'
           or upper(coalesce(annotated.tr_number, '')) like '%' || search_compact || '%'
           or coalesce(annotated.application_number, '') ilike '%' || search_value || '%'
           or coalesce(annotated.chassis_number, '') ilike '%' || search_value || '%')
  ), viewed as materialized (
    select filtered.* from filtered
    where case target_view
      when 'MINE' then filtered.assigned_user_id = auth.uid() and filtered.status not in ('COMPLETED', 'CANCELLED')
      when 'UNASSIGNED' then filtered.assigned_user_id is null and filtered.status not in ('COMPLETED', 'CANCELLED')
      when 'ATTENTION' then filtered.attention is not null
      when 'DOCUMENTS' then filtered.status = 'DOCUMENTS' and not filtered.ready
      when 'READY' then filtered.ready
      when 'VAHAN' then filtered.status = 'SUBMITTED'
      when 'QUERY' then filtered.status = 'QUERY_RAISED'
      when 'TEMPORARY' then filtered.status = 'TEMPORARY'
      when 'REGISTERED' then filtered.status = 'REGISTERED'
      when 'COMPLETED' then filtered.status = 'COMPLETED'
      when 'CLOSED' then filtered.status = 'CANCELLED'
      when 'OPEN' then filtered.status not in ('COMPLETED', 'CANCELLED')
      else true end
  ), paged as (
    select viewed.* from viewed
    order by
      case when target_sort = 'action:asc' then (viewed.attention is null)::int end,
      case when target_sort = 'action:asc' then coalesce(viewed.expected_delivery_date::timestamptz,
        least(viewed.next_followup_at, viewed.due_at), viewed.next_followup_at, viewed.due_at) end asc nulls last,
      case when target_sort = 'updated:desc' then viewed.updated_at end desc,
      case when target_sort = 'created:desc' then viewed.created_at end desc,
      case when target_sort = 'created:asc' then viewed.created_at end asc,
      case when target_sort = 'delivery:asc' then viewed.expected_delivery_date end asc nulls last,
      viewed.created_at desc, viewed.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'view_counts', jsonb_build_object(
      'MINE', (select count(*) from filtered where assigned_user_id = auth.uid() and status not in ('COMPLETED', 'CANCELLED')),
      'UNASSIGNED', (select count(*) from filtered where assigned_user_id is null and status not in ('COMPLETED', 'CANCELLED')),
      'ATTENTION', (select count(*) from filtered where attention is not null),
      'DOCUMENTS', (select count(*) from filtered where status = 'DOCUMENTS' and not ready),
      'READY', (select count(*) from filtered where ready),
      'VAHAN', (select count(*) from filtered where status = 'SUBMITTED'),
      'QUERY', (select count(*) from filtered where status = 'QUERY_RAISED'),
      'TEMPORARY', (select count(*) from filtered where status = 'TEMPORARY'),
      'REGISTERED', (select count(*) from filtered where status = 'REGISTERED'),
      'COMPLETED', (select count(*) from filtered where status = 'COMPLETED'),
      'CLOSED', (select count(*) from filtered where status = 'CANCELLED'),
      'OPEN', (select count(*) from filtered where status not in ('COMPLETED', 'CANCELLED')),
      'ALL', (select count(*) from filtered)),
    'kpis', jsonb_build_object(
      'open', (select count(*) from annotated where status not in ('COMPLETED', 'CANCELLED')),
      'documents', (select count(*) from annotated where status = 'DOCUMENTS' and not ready),
      'ready', (select count(*) from annotated where ready),
      'on_vahan', (select count(*) from annotated where status in ('SUBMITTED', 'QUERY_RAISED')),
      'due_before_delivery', (select count(*) from annotated where status in ('DOCUMENTS', 'SUBMITTED', 'QUERY_RAISED')
                                and expected_delivery_date is not null and expected_delivery_date <= current_date + 7),
      'registered_month', (select count(*) from annotated where status in ('REGISTERED', 'COMPLETED')
                             and registered_at >= month_start)),
    'is_lead', app_private.is_rto_lead(organization),
    'can_manage', app_private.has_permission(organization, 'rto.manage'),
    'viewer_id', auth.uid(),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name) order by branch_row.name)
                          from public.branches branch_row
                          where branch_row.id = any(app_private.rto_branch_ids(organization))), '[]'::jsonb),
    'offices', coalesce((select jsonb_agg(jsonb_build_object('id', office_row.id, 'code', office_row.code, 'name', office_row.name)
                                          order by office_row.code)
                         from public.rto_offices office_row
                         where office_row.organization_id = organization and office_row.deleted_at is null), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'status', paged.status, 'version', paged.version, 'priority', paged.priority,
        'case_number', 'RTO-' || paged.booking_number,
        'branch_id', paged.branch_id,
        'branch_name', (select name from public.branches where id = paged.branch_id),
        'booking_id', paged.booking_id, 'booking_number', paged.booking_number,
        'booking_status', paged.booking_status, 'lead_id', paged.lead_id,
        'expected_delivery_date', paged.expected_delivery_date,
        'customer_id', paged.customer_id, 'customer_name', paged.customer_name,
        'customer_phone', paged.customer_phone,
        'consultant_name', (select full_name from public.profiles where id = paged.consultant_id),
        'vehicle', (select model_row.name || ' ' || variant_row.name from public.vehicle_variants variant_row
                    join public.vehicle_models model_row on model_row.id = variant_row.model_id
                    where variant_row.id = paged.variant_id),
        'registration_type', paged.registration_type, 'buyer_type', paged.buyer_type,
        'office_code', paged.office_code, 'office_name', paged.office_name,
        'registration_number', paged.registration_number, 'registered_at', paged.registered_at,
        'tr_number', paged.tr_number, 'tr_valid_until', paged.tr_valid_until,
        'application_number', paged.application_number, 'submitted_at', paged.submitted_at,
        'query_count', paged.query_count,
        'docs_total', coalesce(paged.docs_total, 0), 'docs_done', coalesce(paged.docs_done, 0),
        'docs_rejected', coalesce(paged.docs_rejected, 0),
        'estimated_amount', paged.estimated_amount, 'paid_amount', paged.paid_amount,
        'tax_paid', paged.tax_paid_at is not null,
        'insured', paged.insured, 'car_allocated', paged.car_allocated, 'ready', paged.ready,
        'cleared', paged.status in ('REGISTERED', 'COMPLETED')
                   or (paged.status = 'TEMPORARY' and paged.tr_valid_until >= current_date),
        'plate_stage', app_private.rto_plate_stage((select c from public.rto_cases c where c.id = paged.id)),
        'rc_stage', app_private.rto_rc_stage((select c from public.rto_cases c where c.id = paged.id)),
        'assigned_user_id', paged.assigned_user_id,
        'assigned_user_name', (select full_name from public.profiles where id = paged.assigned_user_id),
        'due_at', paged.due_at, 'next_followup_at', paged.next_followup_at,
        'attention', paged.attention,
        'close_reason', paged.close_reason,
        'created_at', paged.created_at, 'updated_at', paged.updated_at,
        'last_activity_at', paged.last_activity_at
      ) order by paged.rn)
      from (select paged.*, row_number() over () as rn from paged) paged
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_rto_case_page(text, uuid, uuid, text, uuid, text, date, date, text, integer, integer, text) from public, anon;
grant execute on function public.get_rto_case_page(text, uuid, uuid, text, uuid, text, date, date, text, integer, integer, text) to authenticated;

-- ------------------------------------------------------------------ one case
create or replace function app_private.rto_case_json(target_case_id uuid, include_money boolean)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', case_row.id, 'organization_id', case_row.organization_id, 'status', case_row.status,
    'version', case_row.version, 'priority', case_row.priority,
    'case_number', 'RTO-' || booking_row.booking_number,
    'branch_id', case_row.branch_id, 'branch_name', branch_row.name,
    'assigned_user_id', case_row.assigned_user_id, 'assigned_user_name', assignee_row.full_name,
    'claimed_at', case_row.claimed_at,
    'due_at', case_row.due_at, 'next_followup_at', case_row.next_followup_at,
    'followup_note', case_row.followup_note, 'notes', case_row.notes,
    'created_at', case_row.created_at, 'updated_at', case_row.updated_at,
    'close_reason', case_row.close_reason, 'closed_at', case_row.closed_at,
    'completed_at', case_row.completed_at,
    'registration_type', case_row.registration_type, 'buyer_type', case_row.buyer_type,
    'buyer_name', case_row.buyer_name, 'buyer_address', case_row.buyer_address,
    'invoice_value', case_row.invoice_value, 'fuel', case_row.fuel,
    'cleared', app_private.booking_rto_cleared(case_row.booking_id),
    'blockers', to_jsonb(app_private.rto_submit_blockers(case_row)),
    'booking', jsonb_build_object(
      'id', booking_row.id, 'booking_number', booking_row.booking_number, 'status', booking_row.status,
      'total_value', booking_row.total_value,
      'expected_delivery_date', booking_row.expected_delivery_date, 'lead_id', booking_row.lead_id,
      'created_at', booking_row.created_at, 'color', booking_row.color,
      'consultant_id', booking_row.assigned_user_id, 'consultant_name', consultant_row.full_name,
      'vehicle', (select model_row.name || ' ' || variant_row.name from public.vehicle_variants variant_row
                  join public.vehicle_models model_row on model_row.id = variant_row.model_id
                  where variant_row.id = booking_row.variant_id),
      'delivery_status', (select delivery_row.status from public.delivery_cases delivery_row
                          where delivery_row.booking_id = booking_row.id and delivery_row.deleted_at is null limit 1)),
    'customer', jsonb_build_object(
      'id', customer_row.id, 'name', customer_row.full_name, 'phone', customer_row.primary_phone,
      'email', customer_row.primary_email),
    'car', jsonb_build_object(
      'allocated', app_private.insurance_booking_car(booking_row.id),
      'chassis_number', case_row.chassis_number, 'engine_number', case_row.engine_number),
    'insurance', (select jsonb_build_object('status', insurance_row.status, 'policy_number', insurance_row.policy_number,
                    'insurer', insurance_row.insurer, 'insured', insurance_row.status in ('POLICY_ISSUED', 'OWN_POLICY'))
                  from public.insurance_cases insurance_row
                  where insurance_row.booking_id = booking_row.id and insurance_row.deleted_at is null limit 1),
    'loan', jsonb_build_object(
      'bank', app_private.rto_loan_bank(booking_row.id),
      'finance_status', (select finance_row.status from public.finance_cases finance_row
                         where finance_row.booking_id = booking_row.id and finance_row.deleted_at is null limit 1),
      'case_bank', case_row.hypothecation_bank),
    'office', (select jsonb_build_object('id', office_row.id, 'code', office_row.code, 'name', office_row.name,
                 'state_code', office_row.state_code, 'address', office_row.address, 'contact_phone', office_row.contact_phone)
               from public.rto_offices office_row where office_row.id = case_row.rto_office_id),
    'choice', jsonb_build_object('number', case_row.choice_number, 'fee', case_row.choice_fee,
      'valid_until', case_row.choice_valid_until),
    'estimate', app_private.rto_fee_estimate(case_row),
    'money', jsonb_build_object(
      'estimated', case_row.estimated_amount, 'paid', case_row.paid_amount, 'tax_paid_at', case_row.tax_paid_at,
      'quoted', case when include_money then case_row.quoted_amount end,
      'difference', case when include_money and case_row.quoted_amount is not null and case_row.tax_paid_at is not null
                         then case_row.quoted_amount - case_row.paid_amount end),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object('id', payment_row.id, 'fee_code', payment_row.fee_code,
        'name', payment_row.name, 'amount', payment_row.amount, 'paid_on', payment_row.paid_on,
        'payment_mode', payment_row.payment_mode, 'reference', payment_row.reference,
        'receipt_file_id', payment_row.receipt_file_id,
        'receipt_file_name', (select original_file_name from public.object_files where id = payment_row.receipt_file_id),
        'created_by_name', (select full_name from public.profiles where id = payment_row.created_by),
        'created_at', payment_row.created_at)
        order by payment_row.paid_on, payment_row.created_at)
      from public.rto_case_payments payment_row
      where payment_row.rto_case_id = case_row.id and payment_row.voided_at is null), '[]'::jsonb),
    'vahan', jsonb_build_object('application_number', case_row.application_number,
      'submitted_at', case_row.submitted_at, 'query_count', case_row.query_count,
      'query_reason', case_row.query_reason, 'query_raised_at', case_row.query_raised_at,
      'registration_number', case_row.registration_number, 'registered_at', case_row.registered_at,
      'tr_number', case_row.tr_number, 'tr_issued_at', case_row.tr_issued_at, 'tr_valid_until', case_row.tr_valid_until),
    'plate', jsonb_build_object('stage', app_private.rto_plate_stage(case_row), 'vendor', case_row.plate_vendor,
      'order_number', case_row.plate_order_number, 'ordered_at', case_row.plate_ordered_at,
      'received_at', case_row.plate_received_at, 'fitted_at', case_row.plate_fitted_at,
      'photo_file_id', case_row.plate_photo_file_id,
      'photo_file_name', (select original_file_name from public.object_files where id = case_row.plate_photo_file_id),
      'fitment_uploaded_at', case_row.plate_fitment_uploaded_at),
    'rc', jsonb_build_object('stage', app_private.rto_rc_stage(case_row), 'dispatched_at', case_row.rc_dispatched_at,
      'tracking', case_row.rc_tracking, 'sent_direct', case_row.rc_sent_direct,
      'received_at', case_row.rc_received_at, 'handed_at', case_row.rc_handed_at, 'handed_to', case_row.rc_handed_to,
      'ack_file_id', case_row.rc_ack_file_id,
      'ack_file_name', (select original_file_name from public.object_files where id = case_row.rc_ack_file_id)),
    'settings', (select jsonb_build_object('tr_validity_days', s.tr_validity_days, 'choice_validity_days', s.choice_validity_days,
                   'vahan_alert_days', s.vahan_alert_days, 'plate_alert_days', s.plate_alert_days)
                 from public.rto_settings s where s.organization_id = case_row.organization_id),
    'documents', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', document_row.id, 'document_type', document_row.document_type,
        'doc_group', document_row.doc_group, 'required', document_row.required,
        'auto_source', document_row.auto_source, 'note', document_row.note,
        'status', document_row.status, 'version', document_row.version,
        'object_file_id', document_row.object_file_id, 'file_name', file_row.original_file_name,
        'mime_type', file_row.mime_type, 'seen_offline', document_row.seen_offline,
        'reject_reason', document_row.reject_reason,
        'uploaded_at', document_row.uploaded_at, 'uploaded_by_name', uploader_row.full_name,
        'verified_at', document_row.verified_at, 'verified_by_name', verifier_row.full_name)
        order by document_row.doc_group = case_row.buyer_type desc, document_row.doc_group,
                 document_row.sort_order, document_row.document_type)
      from public.rto_case_documents document_row
      left join public.object_files file_row on file_row.id = document_row.object_file_id
      left join public.profiles uploader_row on uploader_row.id = document_row.uploaded_by
      left join public.profiles verifier_row on verifier_row.id = document_row.verified_by
      where document_row.rto_case_id = case_row.id and document_row.superseded_at is null
    ), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object('id', event_row.id, 'event', event_row.event,
        'from_status', event_row.from_status, 'to_status', event_row.to_status, 'note', event_row.note,
        'metadata', case when include_money then event_row.metadata else event_row.metadata - 'quoted' - 'difference' end,
        'created_at', event_row.created_at, 'actor_name', actor_row.full_name)
        order by event_row.created_at desc, event_row.id)
      from public.rto_case_events event_row
      left join public.profiles actor_row on actor_row.id = event_row.actor_id
      where event_row.rto_case_id = case_row.id
    ), '[]'::jsonb)
  )
  from public.rto_cases case_row
  join public.bookings booking_row on booking_row.id = case_row.booking_id
  join public.customers customer_row on customer_row.id = case_row.customer_id
  join public.branches branch_row on branch_row.id = case_row.branch_id
  left join public.profiles assignee_row on assignee_row.id = case_row.assigned_user_id
  left join public.profiles consultant_row on consultant_row.id = booking_row.assigned_user_id
  where case_row.id = target_case_id;
$$;
revoke all on function app_private.rto_case_json(uuid, boolean) from public, anon, authenticated;

create or replace function public.get_rto_case_detail(target_case_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.view');
  case_row public.rto_cases%rowtype;
  lead boolean := app_private.is_rto_lead(organization);
  can_manage boolean := app_private.has_permission(organization, 'rto.manage');
begin
  select * into case_row from public.rto_cases
  where id = target_case_id and organization_id = organization and deleted_at is null;
  if not found or not app_private.can_access_branch(organization, case_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'RTO_CASE_NOT_FOUND';
  end if;
  return app_private.rto_case_json(case_row.id, lead) || jsonb_build_object(
    'offices', coalesce((select jsonb_agg(jsonb_build_object('id', office_row.id, 'code', office_row.code,
                           'name', office_row.name, 'state_code', office_row.state_code) order by office_row.code)
                         from public.rto_offices office_row
                         where office_row.organization_id = organization and office_row.deleted_at is null
                           and office_row.active), '[]'::jsonb),
    'permissions', jsonb_build_object(
      'is_lead', lead,
      'can_work', can_manage and (lead or case_row.assigned_user_id = auth.uid()),
      'can_take', can_manage and case_row.assigned_user_id is null and case_row.status not in ('COMPLETED', 'CANCELLED'),
      'can_upload', app_private.has_permission(organization, 'document.upload'),
      'can_download', app_private.has_permission(organization, 'document.download')));
end;
$$;
revoke all on function public.get_rto_case_detail(uuid) from public, anon;
grant execute on function public.get_rto_case_detail(uuid) to authenticated;

-- People a case can be given to: active RTO Managers and Executives covering its branch.
create or replace function public.get_rto_assignees(target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.view');
  scope_branch_ids uuid[] := app_private.rto_branch_ids(organization);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', profile_row.id, 'name', profile_row.full_name,
      'role', (select role_row.name from public.user_role_assignments assignment_row
               join public.roles role_row on role_row.id = assignment_row.role_id
               where assignment_row.user_id = profile_row.id and assignment_row.active limit 1),
      'open_cases', (select count(*) from public.rto_cases case_row
                     where case_row.organization_id = organization and case_row.assigned_user_id = profile_row.id
                       and case_row.deleted_at is null and case_row.branch_id = any(scope_branch_ids)
                       and case_row.status not in ('COMPLETED', 'CANCELLED')))
      order by profile_row.full_name)
    from public.profiles profile_row
    where profile_row.id in (
      select person from public.branches branch_row,
        lateral app_private.rto_desk_users(organization, branch_row.id) person
      where branch_row.organization_id = organization
        and (target_branch_id is null or branch_row.id = target_branch_id)
        and branch_row.id = any(scope_branch_ids))
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_rto_assignees(uuid) from public, anon;
grant execute on function public.get_rto_assignees(uuid) to authenticated;

-- ------------------------------------------------------------------ offices and settings
create or replace function public.get_rto_offices(include_inactive boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.view');
  scope_branch_ids uuid[] := app_private.rto_branch_ids(organization);
begin
  perform app_private.ensure_rto_defaults(organization);
  return jsonb_build_object(
    'is_lead', app_private.is_rto_lead(organization),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name)
                          from public.branches where id = any(scope_branch_ids)), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', office_row.id, 'state_code', office_row.state_code, 'code', office_row.code, 'name', office_row.name,
        'address', office_row.address, 'contact_phone', office_row.contact_phone,
        'contact_email', office_row.contact_email, 'notes', office_row.notes,
        'branch_ids', to_jsonb(office_row.branch_ids),
        'branch_names', (select string_agg(name, ', ' order by name) from public.branches where id = any(office_row.branch_ids)),
        'active', office_row.active, 'version', office_row.version,
        'open_cases', stats.open_cases, 'on_vahan', stats.on_vahan, 'registered_30d', stats.registered_30d,
        'avg_days_to_number', stats.avg_days, 'queries_30d', stats.queries)
        order by office_row.active desc, office_row.code)
      from public.rto_offices office_row
      left join lateral (
        select count(*) filter (where c.status not in ('COMPLETED', 'CANCELLED'))::int as open_cases,
          count(*) filter (where c.status in ('SUBMITTED', 'QUERY_RAISED'))::int as on_vahan,
          count(*) filter (where c.registered_at >= now() - interval '30 days')::int as registered_30d,
          round(avg(extract(epoch from c.registered_at - c.submitted_at) / 86400)
                filter (where c.registered_at is not null and c.submitted_at is not null
                          and c.registered_at >= now() - interval '90 days')::numeric, 1) as avg_days,
          count(*) filter (where c.query_raised_at >= now() - interval '30 days')::int as queries
        from public.rto_cases c
        where c.rto_office_id = office_row.id and c.deleted_at is null and c.branch_id = any(scope_branch_ids)
      ) stats on true
      where office_row.organization_id = organization and office_row.deleted_at is null
        and (include_inactive or office_row.active)
    ), '[]'::jsonb));
end;
$$;
revoke all on function public.get_rto_offices(boolean) from public, anon;
grant execute on function public.get_rto_offices(boolean) to authenticated;

create or replace function public.get_rto_settings()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.view');
begin
  perform app_private.ensure_rto_defaults(organization);
  return jsonb_build_object(
    'is_lead', app_private.is_rto_lead(organization),
    'settings', (select jsonb_build_object('tr_validity_days', tr_validity_days, 'choice_validity_days', choice_validity_days,
                   'vahan_alert_days', vahan_alert_days, 'plate_alert_days', plate_alert_days, 'version', version)
                 from public.rto_settings where organization_id = organization),
    'fee_rates', coalesce((
      select jsonb_agg(jsonb_build_object('id', rate_row.id, 'fee_code', rate_row.fee_code, 'name', rate_row.name,
        'state_code', rate_row.state_code, 'fuel', rate_row.fuel, 'price_from', rate_row.price_from,
        'price_to', rate_row.price_to, 'percent', rate_row.percent, 'amount', rate_row.amount,
        'sort_order', rate_row.sort_order, 'active', rate_row.active, 'version', rate_row.version)
        order by rate_row.fee_code <> 'ROAD_TAX', rate_row.state_code nulls last, rate_row.sort_order, rate_row.price_from)
      from public.rto_fee_rates rate_row where rate_row.organization_id = organization), '[]'::jsonb),
    'document_types', coalesce((
      select jsonb_agg(jsonb_build_object('id', type_row.id, 'doc_group', type_row.doc_group,
        'name', type_row.name, 'auto_source', type_row.auto_source, 'required', type_row.required,
        'sort_order', type_row.sort_order, 'active', type_row.active, 'version', type_row.version)
        order by type_row.doc_group, type_row.sort_order, type_row.name)
      from public.rto_document_types type_row where type_row.organization_id = organization), '[]'::jsonb));
end;
$$;
revoke all on function public.get_rto_settings() from public, anon;
grant execute on function public.get_rto_settings() to authenticated;

-- ------------------------------------------------------------------ dashboard
create or replace function public.get_rto_dashboard(
  target_from_date date default null,
  target_to_date date default null,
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
  organization uuid := app_private.rto_actor_org('rto.view');
  lead boolean := app_private.is_rto_lead(organization);
  scope_branch_ids uuid[] := app_private.rto_branch_ids(organization);
  from_date date;
  to_date date;
  period_from timestamptz;
  period_to timestamptz;
  alert_days integer;
  plate_days integer;
  result jsonb;
begin
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  if target_branch_id is not null then
    if not target_branch_id = any(scope_branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    scope_branch_ids := array[target_branch_id];
  end if;
  from_date := coalesce(target_from_date, date_trunc('month', now() at time zone target_timezone)::date);
  to_date := coalesce(target_to_date, (now() at time zone target_timezone)::date);
  if from_date > to_date or to_date - from_date > 400 then
    raise exception using errcode = '22023', message = 'INVALID_RTO_PERIOD';
  end if;
  period_from := from_date::timestamp at time zone target_timezone;
  period_to := (to_date + 1)::timestamp at time zone target_timezone;
  select coalesce(max(s.vahan_alert_days), 3), coalesce(max(s.plate_alert_days), 7) into alert_days, plate_days
  from public.rto_settings s where s.organization_id = organization;

  with cases as materialized (
    select case_row.*, booking_row.booking_number, booking_row.expected_delivery_date,
      customer_row.full_name as customer_name,
      office_row.code as office_code,
      (select count(*) filter (where d.status = 'REJECTED') from public.rto_case_documents d
        where d.rto_case_id = case_row.id and d.superseded_at is null)::int as docs_rejected,
      not exists (select 1 from public.rto_case_documents d where d.rto_case_id = case_row.id and d.superseded_at is null
                    and d.required and d.status in ('MISSING', 'REJECTED')) as papers_complete
    from public.rto_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    join public.customers customer_row on customer_row.id = case_row.customer_id
    left join public.rto_offices office_row on office_row.id = case_row.rto_office_id
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(scope_branch_ids)
  ), live_cases as materialized (
    select cases.*, app_private.rto_case_attention((select c from public.rto_cases c where c.id = cases.id),
      cases.expected_delivery_date, cases.docs_rejected, alert_days, plate_days) as attention
    from cases where cases.status not in ('COMPLETED', 'CANCELLED')
  ), period_cases as materialized (
    select * from cases where created_at >= period_from and created_at < period_to
  ), registered as materialized (
    select * from cases where status in ('REGISTERED', 'COMPLETED')
      and registered_at >= period_from and registered_at < period_to
  ), paid as materialized (
    select * from cases where tax_paid_at >= period_from and tax_paid_at < period_to and status <> 'CANCELLED'
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', from_date, 'to', to_date),
    'is_lead', lead,
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name)
                          from public.branches where id = any(app_private.rto_branch_ids(organization))), '[]'::jsonb),
    'kpis', jsonb_build_object(
      'open', (select count(*) from live_cases),
      'mine_open', (select count(*) from live_cases where assigned_user_id = auth.uid()),
      'unassigned', (select count(*) from live_cases where assigned_user_id is null),
      'documents', (select count(*) from live_cases where status = 'DOCUMENTS' and not papers_complete),
      'ready', (select count(*) from live_cases where status = 'DOCUMENTS'
                  and cardinality(app_private.rto_submit_blockers((select c from public.rto_cases c where c.id = live_cases.id))) = 0),
      'on_vahan', (select count(*) from live_cases where status = 'SUBMITTED'),
      'on_vahan_late', (select count(*) from live_cases where status = 'SUBMITTED'
                          and submitted_at < now() - make_interval(days => alert_days)),
      'queries', (select count(*) from live_cases where status = 'QUERY_RAISED'),
      'due_before_delivery', (select count(*) from live_cases where status in ('DOCUMENTS', 'SUBMITTED', 'QUERY_RAISED')
                                and expected_delivery_date is not null and expected_delivery_date <= current_date + 7),
      'registered_count', (select count(*) from registered),
      'plates_to_fit', (select count(*) from cases where status = 'REGISTERED' and plate_fitted_at is null),
      'fitment_to_upload', (select count(*) from cases where status = 'REGISTERED' and plate_fitted_at is not null
                              and plate_fitment_uploaded_at is null),
      'rc_to_hand', (select count(*) from cases where status = 'REGISTERED' and rc_handed_at is null
                       and (rc_received_at is not null)),
      'temporary', (select count(*) from live_cases where status = 'TEMPORARY'),
      'tr_expiring', (select count(*) from live_cases where status = 'TEMPORARY' and tr_valid_until <= current_date + 7),
      'needs_action', (select count(*) from live_cases where attention is not null),
      'avg_days_to_number', (select round(avg(extract(epoch from registered_at - created_at) / 86400)::numeric, 1) from registered),
      'avg_days_on_vahan', (select round(avg(extract(epoch from registered_at - submitted_at) / 86400)::numeric, 1)
                            from registered where submitted_at is not null)),
    'attention', coalesce((
      select jsonb_agg(item order by item ->> 'sort')
      from (
        select jsonb_build_object('id', live_cases.id, 'case_number', 'RTO-' || live_cases.booking_number,
          'customer_name', live_cases.customer_name, 'status', live_cases.status,
          'reason', live_cases.attention, 'assigned_user_name', (select full_name from public.profiles where id = live_cases.assigned_user_id),
          'expected_delivery_date', live_cases.expected_delivery_date,
          'sort', coalesce(to_char(live_cases.expected_delivery_date, 'YYYYMMDD'), '99999999') || live_cases.id) as item
        from live_cases
        where live_cases.attention is not null
          and (lead or live_cases.assigned_user_id = auth.uid() or live_cases.assigned_user_id is null)
        order by live_cases.expected_delivery_date nulls last, live_cases.created_at
        limit 8) attention_rows), '[]'::jsonb),
    'funnel', jsonb_build_array(
      jsonb_build_object('stage', 'Bookings', 'value', (select count(*) from period_cases)),
      jsonb_build_object('stage', 'Papers complete', 'value', (select count(*) from period_cases
                           where papers_complete or status not in ('DOCUMENTS', 'CANCELLED'))),
      jsonb_build_object('stage', 'On Vahan', 'value', (select count(*) from period_cases
                           where status in ('SUBMITTED', 'QUERY_RAISED', 'TEMPORARY', 'REGISTERED', 'COMPLETED'))),
      jsonb_build_object('stage', 'Registered', 'value', (select count(*) from period_cases where status in ('REGISTERED', 'COMPLETED'))),
      jsonb_build_object('stage', 'Plate fitted', 'value', (select count(*) from period_cases
                           where status in ('REGISTERED', 'COMPLETED') and plate_fitted_at is not null)),
      jsonb_build_object('stage', 'RC handed over', 'value', (select count(*) from period_cases
                           where status in ('REGISTERED', 'COMPLETED') and (rc_handed_at is not null or rc_sent_direct)))),
    'status_counts', (select coalesce(jsonb_object_agg(status, total), '{}'::jsonb)
                      from (select status, count(*) as total from cases group by status) counts),
    'offices', coalesce((
      select jsonb_agg(jsonb_build_object('office', office_label, 'registered', registered_count, 'avg_days', avg_days)
                       order by registered_count desc)
      from (select coalesce(office_code, 'Not set') as office_label, count(*) as registered_count,
              round(avg(extract(epoch from registered_at - coalesce(submitted_at, created_at)) / 86400)::numeric, 1) as avg_days
            from registered group by 1 order by count(*) desc limit 10) office_rows), '[]'::jsonb),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', day, 'opened', opened, 'submitted', submitted, 'registered', registered_count)
                       order by day)
      from (
        select days.day::date as day,
          (select count(*) from period_cases where (created_at at time zone target_timezone)::date = days.day::date) as opened,
          (select count(*) from cases where submitted_at is not null
             and (submitted_at at time zone target_timezone)::date = days.day::date) as submitted,
          (select count(*) from registered where (registered_at at time zone target_timezone)::date = days.day::date) as registered_count
        from generate_series(from_date, to_date, interval '1 day') as days(day)) daily_rows), '[]'::jsonb),
    'team', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('user_id', person, 'name', (select full_name from public.profiles where id = person),
        'open', (select count(*) from live_cases where assigned_user_id = person),
        'needs_action', (select count(*) from live_cases where assigned_user_id = person and attention is not null),
        'registered', (select count(*) from registered where assigned_user_id = person))
        order by (select full_name from public.profiles where id = person))
      from (select distinct person from public.branches branch_row,
              lateral app_private.rto_desk_users(organization, branch_row.id) person
            where branch_row.id = any(scope_branch_ids)) people), '[]'::jsonb) end,
    'money', case when lead then (
      select jsonb_build_object('cases', count(*), 'collected', coalesce(sum(quoted_amount), 0),
        'paid', coalesce(sum(paid_amount), 0),
        'difference', coalesce(sum(quoted_amount), 0) - coalesce(sum(paid_amount), 0),
        'short_cases', count(*) filter (where quoted_amount is not null and paid_amount > quoted_amount))
      from paid) end
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_rto_dashboard(date, date, uuid, text) from public, anon;
grant execute on function public.get_rto_dashboard(date, date, uuid, text) to authenticated;

-- ------------------------------------------------------------------ plates and RC
-- Registered cars whose number plate or RC card is not done, in work queues.
create or replace function public.get_rto_plate_rc_page(
  target_view text default 'PLATE_ORDER',
  target_branch_id uuid default null,
  target_search text default null,
  page_number integer default 1,
  page_size integer default 50
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.rto_actor_org('rto.view');
  scope_branch_ids uuid[];
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  search_compact text;
  lead boolean := app_private.is_rto_lead(organization);
  can_manage boolean := app_private.has_permission(organization, 'rto.manage');
  result jsonb;
begin
  if target_view not in ('PLATE_ORDER', 'PLATE_RECEIVE', 'PLATE_FIT', 'FITMENT_UPLOAD', 'RC_RECEIVE', 'RC_HAND')
     or page_number < 1 or page_size not in (25, 50, 100)
     or char_length(coalesce(search_value, '')) > 160 then
    raise exception using errcode = '22023', message = 'INVALID_RTO_QUERY';
  end if;
  scope_branch_ids := app_private.rto_branch_ids(organization);
  if target_branch_id is not null then
    if not target_branch_id = any(scope_branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    scope_branch_ids := array[target_branch_id];
  end if;
  search_compact := upper(regexp_replace(coalesce(search_value, ''), '[\s\-.]', '', 'g'));

  with scoped as materialized (
    select case_row.*, booking_row.booking_number, booking_row.expected_delivery_date, booking_row.variant_id,
      customer_row.full_name as customer_name, customer_row.primary_phone as customer_phone,
      (select delivery_row.status from public.delivery_cases delivery_row
       where delivery_row.booking_id = case_row.booking_id and delivery_row.deleted_at is null limit 1) as delivery_status,
      case
        when case_row.plate_ordered_at is null then 'PLATE_ORDER'
        when case_row.plate_received_at is null then 'PLATE_RECEIVE'
        when case_row.plate_fitted_at is null then 'PLATE_FIT'
        when case_row.plate_fitment_uploaded_at is null then 'FITMENT_UPLOAD' end as plate_queue,
      case
        when case_row.rc_sent_direct and case_row.rc_handed_at is null then null
        when case_row.rc_received_at is null and case_row.rc_handed_at is null then 'RC_RECEIVE'
        when case_row.rc_handed_at is null then 'RC_HAND' end as rc_queue
    from public.rto_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    join public.customers customer_row on customer_row.id = case_row.customer_id
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(scope_branch_ids) and case_row.status = 'REGISTERED'
      and (search_value is null
           or booking_row.booking_number ilike '%' || search_value || '%'
           or customer_row.full_name ilike '%' || search_value || '%'
           or upper(replace(coalesce(case_row.registration_number, ''), ' ', '')) like '%' || search_compact || '%'
           or coalesce(case_row.plate_order_number, '') ilike '%' || search_value || '%')
  ), viewed as materialized (
    select * from scoped where scoped.plate_queue = target_view or scoped.rc_queue = target_view
  ), paged as (
    select * from viewed order by registered_at nulls last, id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'is_lead', lead,
    'view_counts', jsonb_build_object(
      'PLATE_ORDER', (select count(*) from scoped where plate_queue = 'PLATE_ORDER'),
      'PLATE_RECEIVE', (select count(*) from scoped where plate_queue = 'PLATE_RECEIVE'),
      'PLATE_FIT', (select count(*) from scoped where plate_queue = 'PLATE_FIT'),
      'FITMENT_UPLOAD', (select count(*) from scoped where plate_queue = 'FITMENT_UPLOAD'),
      'RC_RECEIVE', (select count(*) from scoped where rc_queue = 'RC_RECEIVE'),
      'RC_HAND', (select count(*) from scoped where rc_queue = 'RC_HAND')),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name)
                          from public.branches where id = any(app_private.rto_branch_ids(organization))), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'version', paged.version, 'status', paged.status,
        'case_number', 'RTO-' || paged.booking_number, 'booking_number', paged.booking_number,
        'customer_name', paged.customer_name, 'customer_phone', paged.customer_phone,
        'vehicle', (select model_row.name || ' ' || variant_row.name from public.vehicle_variants variant_row
                    join public.vehicle_models model_row on model_row.id = variant_row.model_id
                    where variant_row.id = paged.variant_id),
        'branch_name', (select name from public.branches where id = paged.branch_id),
        'registration_number', paged.registration_number, 'registered_at', paged.registered_at,
        'expected_delivery_date', paged.expected_delivery_date, 'delivery_status', paged.delivery_status,
        'plate_vendor', paged.plate_vendor, 'plate_order_number', paged.plate_order_number,
        'plate_ordered_at', paged.plate_ordered_at, 'plate_received_at', paged.plate_received_at,
        'plate_fitted_at', paged.plate_fitted_at, 'plate_fitment_uploaded_at', paged.plate_fitment_uploaded_at,
        'rc_dispatched_at', paged.rc_dispatched_at, 'rc_tracking', paged.rc_tracking,
        'rc_received_at', paged.rc_received_at,
        'days_waiting', greatest(0, current_date - (coalesce(
          case target_view
            when 'PLATE_ORDER' then paged.registered_at
            when 'PLATE_RECEIVE' then paged.plate_ordered_at
            when 'PLATE_FIT' then paged.plate_received_at
            when 'FITMENT_UPLOAD' then paged.plate_fitted_at
            when 'RC_RECEIVE' then paged.registered_at
            else paged.rc_received_at end, paged.registered_at) at time zone 'Asia/Kolkata')::date),
        'assigned_user_id', paged.assigned_user_id,
        'assigned_user_name', (select full_name from public.profiles where id = paged.assigned_user_id),
        'can_work', can_manage and (lead or paged.assigned_user_id = auth.uid()))
        order by paged.registered_at nulls last, paged.id)
      from paged), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_rto_plate_rc_page(text, uuid, text, integer, integer) from public, anon;
grant execute on function public.get_rto_plate_rc_page(text, uuid, text, integer, integer) to authenticated;
