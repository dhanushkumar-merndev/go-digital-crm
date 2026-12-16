-- Exchange desk, part 3 (owner plan 2026-12-16): what the desk and Sales read.
--   get_exchange_case_page       Exchange Requests and Accepted Exchanges (tabs, KPIs, search, filters)
--   get_exchange_case_detail     one case (Overview, Inspection, Price & offer, Pickup & papers, RC transfer, Timeline)
--   get_exchange_assignees       people a case can be given to
--   get_exchange_evaluations     inspections booked for a day or week, done recently, still to book
--   get_exchange_settings        approval limit, offer validity, inspection points (Exchange Manager edits)
--   get_exchange_dashboard       Dashboard
--   get_sales_exchange_page      Sales: the exchanges of the consultant's own leads and bookings
-- Who sees a case: the Exchange desk of its branch; anyone else with exchange.view who can see the
-- lead or booking it belongs to (a consultant their own, managers by their scope).

create or replace function app_private.exchange_branch_ids(target_organization_id uuid)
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
revoke all on function app_private.exchange_branch_ids(uuid) from public, anon, authenticated;

-- Sales side: the case belongs to a lead or booking the caller can see.
create or replace function app_private.can_see_exchange_through_sales(case_row public.exchange_cases)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(case_row.requested_by = auth.uid(), false)
    or exists (select 1 from public.bookings booking_row
               where booking_row.id = case_row.booking_id
                 and app_private.can_access_record(booking_row.organization_id, booking_row.branch_id,
                       booking_row.team_id, booking_row.assigned_user_id))
    or exists (select 1 from public.leads lead_row
               where lead_row.id = case_row.lead_id
                 and app_private.can_access_record(lead_row.organization_id, lead_row.branch_id,
                       lead_row.team_id, lead_row.assigned_user_id));
$$;
revoke all on function app_private.can_see_exchange_through_sales(public.exchange_cases) from public, anon, authenticated;

-- The step a case is at, in words the desk uses.
create or replace function app_private.exchange_stage(case_row public.exchange_cases)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when case_row.status = 'DRAFT' then 'Draft'
    when case_row.status = 'REQUESTED' then 'To inspect'
    when case_row.status = 'INSPECTION_SCHEDULED' and case_row.inspected_at is null then 'Inspection booked'
    when case_row.status = 'INSPECTION_SCHEDULED' then 'To price'
    when case_row.status = 'EVALUATED' and case_row.offer_approval = 'PENDING' then 'Awaiting approval'
    when case_row.status = 'EVALUATED' and case_row.offer_approval = 'RETURNED' then 'Price sent back'
    when case_row.status = 'EVALUATED' then 'Ready to offer'
    when case_row.status = 'OFFERED' then 'Offer with customer'
    when case_row.status = 'ACCEPTED' then 'To pick up'
    when case_row.status = 'PICKED_UP' then 'RC transfer'
    when case_row.status = 'COMPLETED' then 'Completed'
    when case_row.status = 'REJECTED' then 'Customer declined'
    else 'Cancelled'
  end;
$$;

-- Why a case needs someone now, in words; null when it does not.
create or replace function app_private.exchange_case_attention(case_row public.exchange_cases, target_timezone text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when case_row.status in ('DRAFT', 'COMPLETED', 'REJECTED', 'CANCELLED') then null
    when case_row.status = 'OFFERED' and case_row.offer_valid_until < (now() at time zone target_timezone)::date
      then 'Offer expired ' || to_char(case_row.offer_valid_until, 'DD Mon')
    when case_row.status = 'INSPECTION_SCHEDULED' and case_row.inspected_at is null and case_row.inspection_at < now()
      then 'Inspection was due ' || to_char(case_row.inspection_at at time zone target_timezone, 'DD Mon HH24:MI')
    when case_row.status = 'EVALUATED' and case_row.offer_approval = 'PENDING' then 'Price awaiting approval'
    when case_row.status = 'EVALUATED' and case_row.offer_approval = 'RETURNED' then 'Price sent back by the Manager'
    when case_row.status = 'ACCEPTED' and exists (
           select 1 from public.delivery_cases delivery
           where delivery.booking_id = case_row.booking_id and delivery.status = 'READY' and delivery.deleted_at is null)
      then 'New car ready: pick up the old car'
    when case_row.status = 'OFFERED' and case_row.offer_valid_until <= (now() at time zone target_timezone)::date + 1
      then 'Offer ends ' || to_char(case_row.offer_valid_until, 'DD Mon')
    when case_row.status = 'INSPECTION_SCHEDULED' and case_row.inspected_at is not null and case_row.proposed_value is null
      then 'Inspected, price not set'
    when case_row.status = 'REQUESTED' and case_row.created_at < now() - interval '2 days'
      then 'Requested ' || to_char(case_row.created_at at time zone target_timezone, 'DD Mon') || ', no inspection booked'
    when case_row.status = 'PICKED_UP' and case_row.picked_up_at < now() - interval '15 days' and case_row.rc_transfer_submitted_on is null
      then 'Picked up ' || to_char(case_row.picked_up_at at time zone target_timezone, 'DD Mon') || ', RC transfer not filed'
    when case_row.next_followup_at is not null and case_row.next_followup_at < now() then 'Follow-up overdue'
    when case_row.assigned_user_id is null then 'Not taken yet'
    else null
  end;
$$;
revoke all on function app_private.exchange_case_attention(public.exchange_cases, text) from public, anon, authenticated;

-- ------------------------------------------------------------------ case list (desk)
create or replace function public.get_exchange_case_page(
  target_view text default 'OPEN',
  target_branch_id uuid default null,
  target_assignee uuid default null,
  target_brand text default null,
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
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  scope_branch_ids uuid[];
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  brand_value text := nullif(btrim(coalesce(target_brand, '')), '');
  search_digits text;
  search_compact text;
  today date;
  month_start timestamptz;
  open_statuses text[] := array['REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED', 'PICKED_UP'];
  result jsonb;
begin
  if target_view not in ('MINE', 'UNASSIGNED', 'ATTENTION', 'TO_INSPECT', 'TO_PRICE', 'APPROVAL', 'OFFERED',
                         'ACCEPTED', 'PICKED_UP', 'COMPLETED', 'CLOSED', 'OPEN', 'ALL')
     or target_sort not in ('action:asc', 'inspection:asc', 'updated:desc', 'created:desc', 'value:desc', 'picked:desc')
     or page_number < 1 or page_size not in (25, 50, 100)
     or (target_from_date is not null and target_to_date is not null and target_from_date > target_to_date)
     or char_length(coalesce(search_value, '')) > 160 or char_length(coalesce(brand_value, '')) > 80 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_QUERY';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  scope_branch_ids := app_private.exchange_branch_ids(organization);
  if target_branch_id is not null then
    if not target_branch_id = any(scope_branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    scope_branch_ids := array[target_branch_id];
  end if;
  search_digits := regexp_replace(coalesce(search_value, ''), '\D', '', 'g');
  search_compact := upper(regexp_replace(coalesce(search_value, ''), '[\s\-.]', '', 'g'));
  today := (now() at time zone target_timezone)::date;
  month_start := date_trunc('month', now() at time zone target_timezone) at time zone target_timezone;

  with scoped as materialized (
    select case_row.id, case_row.status, case_row.version, case_row.priority, case_row.branch_id,
      case_row.case_number, case_row.booking_id, case_row.lead_id, case_row.customer_id,
      case_row.assigned_user_id, case_row.requested_by, case_row.inspection_at, case_row.inspection_place,
      case_row.inspected_at, case_row.offer_approval, case_row.customer_expected_value, case_row.proposed_value,
      case_row.offered_value, case_row.accepted_value, case_row.offer_valid_until, case_row.picked_up_at,
      case_row.credit_amount, case_row.loan_payoff_amount, case_row.hypothecated, case_row.loan_outstanding,
      case_row.rc_transfer_submitted_on, case_row.rc_transferred_on, case_row.completed_at, case_row.odometer_km,
      case_row.next_followup_at, case_row.close_reason, case_row.rejection_reason,
      case_row.created_at, case_row.updated_at, case_row.last_activity_at,
      booking_row.booking_number, booking_row.status as booking_status,
      customer_row.full_name as customer_name, customer_row.primary_phone as customer_phone,
      vehicle_row.registration, vehicle_row.normalized_registration, vehicle_row.brand, vehicle_row.model,
      app_private.exchange_vehicle_label(case_row) as vehicle,
      app_private.exchange_stage(case_row) as stage,
      app_private.exchange_case_attention(case_row, target_timezone) as attention,
      cardinality(app_private.exchange_papers_missing(case_row, 'PICKUP')) as papers_missing_pickup,
      cardinality(app_private.exchange_papers_missing(case_row, 'TRANSFER')) as papers_missing_transfer
    from public.exchange_cases case_row
    join public.customers customer_row on customer_row.id = case_row.customer_id
    left join public.bookings booking_row on booking_row.id = case_row.booking_id
    left join public.customer_vehicles vehicle_row on vehicle_row.id = case_row.vehicle_id
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.status <> 'DRAFT'
      and case_row.branch_id = any(scope_branch_ids)
  ), filtered as materialized (
    select scoped.* from scoped
    where (target_assignee is null or scoped.assigned_user_id = target_assignee)
      and (brand_value is null or scoped.brand ilike brand_value || '%')
      and (target_from_date is null or (scoped.created_at at time zone target_timezone)::date >= target_from_date)
      and (target_to_date is null or (scoped.created_at at time zone target_timezone)::date <= target_to_date)
      and (search_value is null
           or scoped.case_number ilike '%' || search_value || '%'
           or coalesce(scoped.booking_number, '') ilike '%' || search_value || '%'
           or scoped.customer_name ilike '%' || search_value || '%'
           or (char_length(search_digits) >= 4 and scoped.customer_phone ilike '%' || search_digits || '%')
           or (char_length(search_compact) >= 3 and upper(replace(coalesce(scoped.registration, ''), ' ', '')) like '%' || search_compact || '%')
           or coalesce(scoped.vehicle, '') ilike '%' || search_value || '%')
  ), viewed as materialized (
    select filtered.* from filtered
    where case target_view
      when 'MINE' then filtered.assigned_user_id = auth.uid() and filtered.status = any(open_statuses)
      when 'UNASSIGNED' then filtered.assigned_user_id is null and filtered.status = any(open_statuses)
      when 'ATTENTION' then filtered.attention is not null
      when 'TO_INSPECT' then filtered.status = 'REQUESTED' or (filtered.status = 'INSPECTION_SCHEDULED' and filtered.inspected_at is null)
      when 'TO_PRICE' then (filtered.status = 'INSPECTION_SCHEDULED' and filtered.inspected_at is not null)
                           or (filtered.status = 'EVALUATED' and filtered.offer_approval <> 'PENDING')
      when 'APPROVAL' then filtered.status = 'EVALUATED' and filtered.offer_approval = 'PENDING'
      when 'OFFERED' then filtered.status = 'OFFERED'
      when 'ACCEPTED' then filtered.status = 'ACCEPTED'
      when 'PICKED_UP' then filtered.status = 'PICKED_UP'
      when 'COMPLETED' then filtered.status = 'COMPLETED'
      when 'CLOSED' then filtered.status in ('REJECTED', 'CANCELLED')
      when 'OPEN' then filtered.status = any(open_statuses)
      else true end
  ), paged as (
    select viewed.* from viewed
    order by
      case when target_sort = 'action:asc' then (viewed.attention is null)::int end,
      case when target_sort = 'action:asc' then coalesce(viewed.inspection_at, viewed.offer_valid_until::timestamptz, viewed.next_followup_at) end asc nulls last,
      case when target_sort = 'inspection:asc' then viewed.inspection_at end asc nulls last,
      case when target_sort = 'updated:desc' then viewed.updated_at end desc,
      case when target_sort = 'created:desc' then viewed.created_at end desc,
      case when target_sort = 'value:desc' then coalesce(viewed.accepted_value, viewed.offered_value, viewed.proposed_value) end desc nulls last,
      case when target_sort = 'picked:desc' then viewed.picked_up_at end desc nulls last,
      viewed.created_at desc, viewed.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'view_counts', jsonb_build_object(
      'MINE', (select count(*) from filtered where assigned_user_id = auth.uid() and status = any(open_statuses)),
      'UNASSIGNED', (select count(*) from filtered where assigned_user_id is null and status = any(open_statuses)),
      'ATTENTION', (select count(*) from filtered where attention is not null),
      'TO_INSPECT', (select count(*) from filtered where status = 'REQUESTED' or (status = 'INSPECTION_SCHEDULED' and inspected_at is null)),
      'TO_PRICE', (select count(*) from filtered where (status = 'INSPECTION_SCHEDULED' and inspected_at is not null)
                                                     or (status = 'EVALUATED' and offer_approval <> 'PENDING')),
      'APPROVAL', (select count(*) from filtered where status = 'EVALUATED' and offer_approval = 'PENDING'),
      'OFFERED', (select count(*) from filtered where status = 'OFFERED'),
      'ACCEPTED', (select count(*) from filtered where status = 'ACCEPTED'),
      'PICKED_UP', (select count(*) from filtered where status = 'PICKED_UP'),
      'COMPLETED', (select count(*) from filtered where status = 'COMPLETED'),
      'CLOSED', (select count(*) from filtered where status in ('REJECTED', 'CANCELLED')),
      'OPEN', (select count(*) from filtered where status = any(open_statuses)),
      'ALL', (select count(*) from filtered)),
    'kpis', jsonb_build_object(
      'open', (select count(*) from scoped where status = any(open_statuses)),
      'to_inspect_today', (select count(*) from scoped where status = 'INSPECTION_SCHEDULED' and inspected_at is null
                             and (inspection_at at time zone target_timezone)::date = today),
      'awaiting_approval', (select count(*) from scoped where status = 'EVALUATED' and offer_approval = 'PENDING'),
      'offers_out', (select count(*) from scoped where status = 'OFFERED'),
      'to_pick_up', (select count(*) from scoped where status = 'ACCEPTED'),
      'rc_pending', (select count(*) from scoped where status = 'PICKED_UP'),
      'completed_month', (select count(*) from scoped where status = 'COMPLETED' and completed_at >= month_start)),
    'is_lead', app_private.is_exchange_lead(organization),
    'viewer_id', auth.uid(),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name) order by branch_row.name)
                          from public.branches branch_row
                          where branch_row.id = any(app_private.exchange_branch_ids(organization))), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'status', paged.status, 'version', paged.version, 'priority', paged.priority,
        'case_number', paged.case_number, 'stage', paged.stage,
        'branch_id', paged.branch_id, 'branch_name', (select name from public.branches where id = paged.branch_id),
        'booking_id', paged.booking_id, 'booking_number', paged.booking_number, 'booking_status', paged.booking_status,
        'lead_id', paged.lead_id,
        'customer_id', paged.customer_id, 'customer_name', paged.customer_name, 'customer_phone', paged.customer_phone,
        'requested_by_name', (select full_name from public.profiles where id = paged.requested_by),
        'vehicle', paged.vehicle, 'registration', paged.registration, 'odometer_km', paged.odometer_km,
        'inspection_at', paged.inspection_at, 'inspection_place', paged.inspection_place, 'inspected_at', paged.inspected_at,
        'expected_value', paged.customer_expected_value, 'proposed_value', paged.proposed_value,
        'offered_value', paged.offered_value, 'agreed_value', paged.accepted_value,
        'offer_valid_until', paged.offer_valid_until, 'offer_approval', paged.offer_approval,
        'picked_up_at', paged.picked_up_at, 'credit_amount', paged.credit_amount,
        'loan_payoff_amount', paged.loan_payoff_amount,
        'on_loan', coalesce(paged.hypothecated, false), 'loan_outstanding', paged.loan_outstanding,
        'papers_missing_pickup', paged.papers_missing_pickup, 'papers_missing_transfer', paged.papers_missing_transfer,
        'rc_transfer_submitted_on', paged.rc_transfer_submitted_on, 'rc_transferred_on', paged.rc_transferred_on,
        'completed_at', paged.completed_at,
        'assigned_user_id', paged.assigned_user_id,
        'assigned_user_name', (select full_name from public.profiles where id = paged.assigned_user_id),
        'next_followup_at', paged.next_followup_at,
        'attention', paged.attention,
        'close_reason', coalesce(paged.rejection_reason, paged.close_reason),
        'created_at', paged.created_at, 'updated_at', paged.updated_at, 'last_activity_at', paged.last_activity_at
      ) order by paged.rn)
      from (select paged.*, row_number() over () as rn from paged) paged
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_exchange_case_page(text, uuid, uuid, text, text, date, date, text, integer, integer, text) from public, anon;
grant execute on function public.get_exchange_case_page(text, uuid, uuid, text, text, date, date, text, integer, integer, text) to authenticated;

-- ------------------------------------------------------------------ one case
create or replace function app_private.exchange_case_json(target_case_id uuid, include_internal boolean)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', case_row.id, 'organization_id', case_row.organization_id, 'status', case_row.status,
    'version', case_row.version, 'priority', case_row.priority, 'case_number', case_row.case_number,
    'stage', app_private.exchange_stage(case_row),
    'attention', app_private.exchange_case_attention(case_row, 'Asia/Kolkata'),
    'branch_id', case_row.branch_id, 'branch_name', branch_row.name,
    'assigned_user_id', case_row.assigned_user_id, 'assigned_user_name', assignee_row.full_name,
    'claimed_at', case_row.claimed_at,
    'requested_by', case_row.requested_by, 'requested_by_name', requester_row.full_name,
    'next_followup_at', case_row.next_followup_at, 'followup_note', case_row.followup_note,
    'notes', case_row.notes, 'created_at', case_row.created_at, 'updated_at', case_row.updated_at,
    'close_reason', case_row.close_reason, 'closed_at', case_row.closed_at,
    'customer', jsonb_build_object('id', customer_row.id, 'name', customer_row.full_name,
      'phone', customer_row.primary_phone, 'email', customer_row.primary_email),
    'lead', (select jsonb_build_object('id', lead_row.id, 'stage', lead_row.lifecycle_status,
               'consultant_name', (select full_name from public.profiles where id = lead_row.assigned_user_id))
             from public.leads lead_row where lead_row.id = case_row.lead_id),
    'booking', (select jsonb_build_object('id', booking_row.id, 'booking_number', booking_row.booking_number,
                  'status', booking_row.status, 'total_value', booking_row.total_value,
                  'expected_delivery_date', booking_row.expected_delivery_date,
                  'consultant_name', (select full_name from public.profiles where id = booking_row.assigned_user_id),
                  'vehicle', app_private.delivery_vehicle_label(booking_row.variant_id),
                  'payment', app_private.booking_payment_summary(booking_row),
                  'delivery_status', (select status from public.delivery_cases d
                                      where d.booking_id = booking_row.id and d.deleted_at is null limit 1))
                from public.bookings booking_row where booking_row.id = case_row.booking_id),
    'vehicle', jsonb_build_object(
      'id', vehicle_row.id, 'label', app_private.exchange_vehicle_label(case_row),
      'registration', vehicle_row.registration, 'brand', vehicle_row.brand, 'model', vehicle_row.model,
      'variant', vehicle_row.variant, 'model_year', vehicle_row.model_year,
      'fuel_type', case_row.fuel_type, 'transmission', case_row.transmission, 'colour', case_row.colour,
      'odometer_km', case_row.odometer_km, 'ownership', case_row.ownership, 'owners_count', case_row.owners_count),
    'inspection', jsonb_build_object(
      'at', case_row.inspection_at, 'place', case_row.inspection_place, 'address', case_row.inspection_address,
      'inspected_at', case_row.inspected_at,
      'inspected_by_name', (select full_name from public.profiles where id = case_row.inspected_by),
      'condition_grade', case_row.condition_grade, 'note', case_row.inspection_note,
      'items', coalesce((select jsonb_agg(jsonb_build_object('id', item.id, 'code', item.code, 'category', item.category,
                           'label', item.label, 'grade', item.grade, 'note', item.note) order by item.sort_order)
                         from public.exchange_inspection_items item where item.exchange_case_id = case_row.id), '[]'::jsonb),
      'photos', coalesce((select jsonb_agg(jsonb_build_object('id', file_row.id, 'name', file_row.original_file_name,
                           'mime_type', file_row.mime_type))
                         from public.object_files file_row where file_row.id = any(case_row.photo_file_ids)
                           and file_row.deleted_at is null), '[]'::jsonb)),
    'checks', jsonb_build_object(
      'rc_verified', case_row.rc_verified, 'insurance_type', case_row.insurance_type,
      'insurance_valid_until', case_row.insurance_valid_until, 'insurance_claims', case_row.insurance_claims,
      'hypothecated', case_row.hypothecated, 'loan_bank', case_row.loan_bank,
      'loan_outstanding', case_row.loan_outstanding, 'challan_amount', case_row.challan_amount),
    'price', jsonb_build_object(
      'expected_value', case_row.customer_expected_value,
      'market_value', case when include_internal then case_row.market_value end,
      'refurbishment_estimate', case when include_internal then case_row.refurbishment_estimate end,
      'proposed_value', case_row.proposed_value, 'proposed_at', case_row.proposed_at,
      'proposed_by_name', (select full_name from public.profiles where id = case_row.proposed_by),
      'offer_approval', case_row.offer_approval, 'approval_requested_at', case_row.approval_requested_at,
      'approved_at', case_row.approved_at,
      'approved_by_name', (select full_name from public.profiles where id = case_row.approved_by),
      'approval_note', case_row.approval_note,
      'offered_value', case_row.offered_value, 'offered_at', case_row.offered_at,
      'offer_valid_until', case_row.offer_valid_until, 'offer_count', case_row.offer_count,
      'customer_informed_at', case_row.customer_informed_at, 'informed_channel', case_row.informed_channel,
      'agreed_value', case_row.accepted_value, 'decided_at', case_row.decided_at,
      'decided_by_name', (select full_name from public.profiles where id = case_row.decided_by),
      'rejection_reason', case_row.rejection_reason),
    'pickup', jsonb_build_object(
      'picked_up_at', case_row.picked_up_at,
      'picked_up_by_name', (select full_name from public.profiles where id = case_row.picked_up_by),
      'odometer_km', case_row.pickup_odometer_km,
      'loan_payoff_amount', case_row.loan_payoff_amount, 'loan_payoff_bank', case_row.loan_payoff_bank,
      'loan_payoff_at', case_row.loan_payoff_at,
      'credit_amount', case_row.credit_amount, 'shortfall_amount', case_row.shortfall_amount,
      'credit_payment_id', case_row.credit_payment_id,
      'papers_missing_pickup', to_jsonb(app_private.exchange_papers_missing(case_row, 'PICKUP')),
      'papers_missing_transfer', to_jsonb(app_private.exchange_papers_missing(case_row, 'TRANSFER')),
      'papers', coalesce((select jsonb_agg(jsonb_build_object('id', item.id, 'code', item.code, 'label', item.label,
                           'needed_for', item.needed_for, 'optional', item.optional, 'loan_only', item.loan_only,
                           'needed', not item.optional and (not item.loan_only or coalesce(case_row.hypothecated, false)),
                           'received', item.received, 'not_applicable', item.not_applicable, 'version', item.version,
                           'file_id', item.file_id,
                           'file_name', (select original_file_name from public.object_files where id = item.file_id),
                           'received_at', item.received_at,
                           'received_by_name', (select full_name from public.profiles where id = item.received_by))
                           order by item.sort_order)
                         from public.exchange_paper_items item where item.exchange_case_id = case_row.id), '[]'::jsonb)),
    'transfer', jsonb_build_object(
      'submitted_on', case_row.rc_transfer_submitted_on, 'office', case_row.rc_transfer_office,
      'transferred_on', case_row.rc_transferred_on, 'new_rc_file_id', case_row.new_rc_file_id,
      'new_rc_file_name', (select original_file_name from public.object_files where id = case_row.new_rc_file_id),
      'sent_to_yard_at', case_row.sent_to_yard_at, 'completed_at', case_row.completed_at),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object('id', event_row.id, 'event', event_row.event,
        'from_status', event_row.from_status, 'to_status', event_row.to_status,
        'note', event_row.note, 'metadata', event_row.metadata,
        'created_at', event_row.created_at, 'actor_name', actor_row.full_name)
        order by event_row.created_at desc, event_row.id)
      from public.exchange_case_events event_row
      left join public.profiles actor_row on actor_row.id = event_row.actor_id
      where event_row.exchange_case_id = case_row.id
        and (include_internal or event_row.event not in ('price_proposed', 'approval_returned'))
    ), '[]'::jsonb)
  )
  from public.exchange_cases case_row
  join public.customers customer_row on customer_row.id = case_row.customer_id
  join public.branches branch_row on branch_row.id = case_row.branch_id
  left join public.customer_vehicles vehicle_row on vehicle_row.id = case_row.vehicle_id
  left join public.profiles assignee_row on assignee_row.id = case_row.assigned_user_id
  left join public.profiles requester_row on requester_row.id = case_row.requested_by
  where case_row.id = target_case_id;
$$;
revoke all on function app_private.exchange_case_json(uuid, boolean) from public, anon, authenticated;

create or replace function public.get_exchange_case_detail(target_case_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.view');
  case_row public.exchange_cases%rowtype;
  lead boolean := app_private.is_exchange_lead(organization);
  desk boolean;
  can_manage boolean := app_private.has_permission(organization, 'exchange.manage');
  open_statuses text[] := array['REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED', 'PICKED_UP'];
begin
  select * into case_row from public.exchange_cases
  where id = target_case_id and organization_id = organization and deleted_at is null;
  if not found then
    raise exception using errcode = 'P0002', message = 'EXCHANGE_CASE_NOT_FOUND';
  end if;
  desk := can_manage and app_private.can_access_branch(organization, case_row.branch_id);
  if not desk and not app_private.can_see_exchange_through_sales(case_row) then
    raise exception using errcode = 'P0002', message = 'EXCHANGE_CASE_NOT_FOUND';
  end if;
  return app_private.exchange_case_json(case_row.id, desk) || jsonb_build_object(
    'settings', (select jsonb_build_object('approval_limit', s.approval_limit, 'offer_valid_days', s.offer_valid_days)
                 from public.exchange_settings s where s.organization_id = organization),
    'permissions', jsonb_build_object(
      'is_lead', lead,
      'is_desk', desk,
      'can_work', desk and (lead or coalesce(case_row.assigned_user_id = auth.uid(), false)),
      'can_take', desk and case_row.assigned_user_id is null and case_row.status = any(open_statuses),
      'can_answer', case_row.status = 'OFFERED'
                    and ((desk and (lead or coalesce(case_row.assigned_user_id = auth.uid(), false)))
                         or (app_private.has_permission(organization, 'exchange.request')
                             and app_private.can_see_exchange_through_sales(case_row))),
      'can_upload', app_private.has_permission(organization, 'document.upload'),
      'can_download', app_private.has_permission(organization, 'document.download')));
end;
$$;
revoke all on function public.get_exchange_case_detail(uuid) from public, anon;
grant execute on function public.get_exchange_case_detail(uuid) to authenticated;

-- People a case can be given to: active Exchange Managers and Executives covering its branch.
create or replace function public.get_exchange_assignees(target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  scope_branch_ids uuid[] := app_private.exchange_branch_ids(organization);
begin
  if target_branch_id is not null and not target_branch_id = any(scope_branch_ids) then
    raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', profile_row.id, 'name', profile_row.full_name,
      'role', (select role_row.name from public.user_role_assignments assignment_row
               join public.roles role_row on role_row.id = assignment_row.role_id
               where assignment_row.user_id = profile_row.id and assignment_row.active
                 and role_row.role_key in ('exchange_manager', 'exchange_executive') limit 1),
      'open_cases', (select count(*) from public.exchange_cases case_row
                     where case_row.organization_id = organization and case_row.assigned_user_id = profile_row.id
                       and case_row.deleted_at is null and case_row.branch_id = any(scope_branch_ids)
                       and case_row.status in ('REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED', 'PICKED_UP')),
      'inspections_today', (select count(*) from public.exchange_cases case_row
                     where case_row.organization_id = organization and case_row.assigned_user_id = profile_row.id
                       and case_row.deleted_at is null and case_row.status = 'INSPECTION_SCHEDULED'
                       and case_row.inspected_at is null
                       and (case_row.inspection_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date))
      order by profile_row.full_name)
    from public.profiles profile_row
    where profile_row.id in (
      select person from public.branches branch_row,
        lateral app_private.exchange_desk_users(organization, branch_row.id) person
      where branch_row.id = any(case when target_branch_id is null then scope_branch_ids else array[target_branch_id] end))
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_exchange_assignees(uuid) from public, anon;
grant execute on function public.get_exchange_assignees(uuid) to authenticated;

-- ------------------------------------------------------------------ evaluations
-- Inspections booked from target_from_date for target_days days, inspections done in the last
-- fortnight with their price, and requests with no inspection booked yet.
create or replace function public.get_exchange_evaluations(
  target_branch_id uuid default null,
  target_assignee uuid default null,
  target_from_date date default null,
  target_days integer default 7,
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
  scope_branch_ids uuid[] := app_private.exchange_branch_ids(organization);
  from_date date;
  period_from timestamptz;
  period_to timestamptz;
begin
  if target_days is null or target_days not between 1 and 31 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_QUERY';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  if target_branch_id is not null then
    if not target_branch_id = any(scope_branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    scope_branch_ids := array[target_branch_id];
  end if;
  from_date := coalesce(target_from_date, (now() at time zone target_timezone)::date);
  period_from := from_date::timestamp at time zone target_timezone;
  period_to := (from_date + target_days)::timestamp at time zone target_timezone;

  return jsonb_build_object(
    'from', from_date, 'days', target_days,
    'is_lead', app_private.is_exchange_lead(organization),
    'booked', coalesce((
      select jsonb_agg(jsonb_build_object('id', case_row.id, 'case_number', case_row.case_number,
        'version', case_row.version, 'status', case_row.status,
        'customer_name', customer_row.full_name, 'customer_phone', customer_row.primary_phone,
        'vehicle', app_private.exchange_vehicle_label(case_row), 'registration', vehicle_row.registration,
        'inspection_at', case_row.inspection_at, 'place', case_row.inspection_place, 'address', case_row.inspection_address,
        'inspected', case_row.inspected_at is not null,
        'assigned_user_id', case_row.assigned_user_id,
        'assigned_user_name', (select full_name from public.profiles where id = case_row.assigned_user_id),
        'branch_name', (select name from public.branches where id = case_row.branch_id))
        order by case_row.inspection_at)
      from public.exchange_cases case_row
      join public.customers customer_row on customer_row.id = case_row.customer_id
      left join public.customer_vehicles vehicle_row on vehicle_row.id = case_row.vehicle_id
      where case_row.organization_id = organization and case_row.deleted_at is null
        and case_row.branch_id = any(scope_branch_ids)
        and case_row.inspection_at >= period_from and case_row.inspection_at < period_to
        and case_row.status not in ('CANCELLED', 'DRAFT')
        and (target_assignee is null or case_row.assigned_user_id = target_assignee)), '[]'::jsonb),
    'to_book', coalesce((
      select jsonb_agg(item order by item ->> 'created_at')
      from (
        select jsonb_build_object('id', case_row.id, 'case_number', case_row.case_number, 'version', case_row.version,
          'customer_name', customer_row.full_name, 'customer_phone', customer_row.primary_phone,
          'vehicle', app_private.exchange_vehicle_label(case_row), 'created_at', case_row.created_at,
          'assigned_user_id', case_row.assigned_user_id,
          'assigned_user_name', (select full_name from public.profiles where id = case_row.assigned_user_id),
          'booking_number', (select booking_number from public.bookings where id = case_row.booking_id)) as item
        from public.exchange_cases case_row
        join public.customers customer_row on customer_row.id = case_row.customer_id
        where case_row.organization_id = organization and case_row.deleted_at is null
          and case_row.branch_id = any(scope_branch_ids) and case_row.status = 'REQUESTED'
          and (target_assignee is null or case_row.assigned_user_id = target_assignee or case_row.assigned_user_id is null)
        order by case_row.created_at limit 50) rows), '[]'::jsonb),
    'done', coalesce((
      select jsonb_agg(item order by item ->> 'inspected_at' desc)
      from (
        select jsonb_build_object('id', case_row.id, 'case_number', case_row.case_number, 'status', case_row.status,
          'stage', app_private.exchange_stage(case_row),
          'customer_name', customer_row.full_name, 'vehicle', app_private.exchange_vehicle_label(case_row),
          'inspected_at', case_row.inspected_at, 'condition_grade', case_row.condition_grade,
          'expected_value', case_row.customer_expected_value, 'proposed_value', case_row.proposed_value,
          'offered_value', case_row.offered_value,
          'inspected_by_name', (select full_name from public.profiles where id = case_row.inspected_by)) as item
        from public.exchange_cases case_row
        join public.customers customer_row on customer_row.id = case_row.customer_id
        where case_row.organization_id = organization and case_row.deleted_at is null
          and case_row.branch_id = any(scope_branch_ids)
          and case_row.inspected_at >= now() - interval '14 days'
          and (target_assignee is null or case_row.inspected_by = target_assignee or case_row.assigned_user_id = target_assignee)
        order by case_row.inspected_at desc limit 50) rows), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_exchange_evaluations(uuid, uuid, date, integer, text) from public, anon;
grant execute on function public.get_exchange_evaluations(uuid, uuid, date, integer, text) to authenticated;

-- ------------------------------------------------------------------ settings
create or replace function public.get_exchange_settings()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  settings public.exchange_settings%rowtype;
begin
  select * into settings from public.exchange_settings where organization_id = organization;
  return jsonb_build_object(
    'approval_limit', coalesce(settings.approval_limit, 300000),
    'offer_valid_days', coalesce(settings.offer_valid_days, 7),
    'version', coalesce(settings.version, 0),
    'updated_at', settings.updated_at,
    'updated_by_name', (select full_name from public.profiles where id = settings.updated_by),
    'is_lead', app_private.is_exchange_lead(organization),
    'points', (select jsonb_agg(jsonb_build_object('code', point.code, 'category', point.category, 'label', point.label,
                 'enabled', not point.code = any(coalesce(settings.disabled_points, '{}'))) order by point.sort_order)
               from (values
                 ('BODY_PANELS', 'EXTERIOR', 'Body panels: dents and scratches', 1), ('REPAINT', 'EXTERIOR', 'Repainted panels', 2),
                 ('RUST', 'EXTERIOR', 'Rust or corrosion', 3), ('BUMPERS', 'EXTERIOR', 'Bumpers and grille', 4),
                 ('GLASS', 'EXTERIOR', 'Windshield and glass', 5), ('LIGHTS', 'EXTERIOR', 'Headlamps and tail lamps', 6),
                 ('SEATS', 'INTERIOR', 'Seats and upholstery', 11), ('DASHBOARD', 'INTERIOR', 'Dashboard and controls', 12),
                 ('AC', 'INTERIOR', 'AC cooling', 13), ('INFOTAINMENT', 'INTERIOR', 'Music system and screen', 14),
                 ('ROOF_CARPET', 'INTERIOR', 'Roof liner and carpets', 15), ('FLOOD_SIGNS', 'INTERIOR', 'Smell or water marks (flood signs)', 16),
                 ('ENGINE_START', 'ENGINE', 'Engine start and idle', 21), ('ENGINE_NOISE', 'ENGINE', 'Engine noise and smoke', 22),
                 ('LEAKS', 'ENGINE', 'Oil or coolant leaks', 23), ('GEARBOX', 'ENGINE', 'Gearbox and clutch', 24),
                 ('BATTERY', 'ENGINE', 'Battery', 25), ('SUSPENSION', 'UNDERBODY', 'Suspension and steering', 31),
                 ('BRAKES', 'UNDERBODY', 'Brakes', 32), ('CHASSIS', 'UNDERBODY', 'Chassis and pillars (accident repair)', 33),
                 ('EXHAUST', 'UNDERBODY', 'Exhaust', 34), ('TYRES', 'TYRES', 'Tyres: tread and age', 41),
                 ('SPARE', 'TYRES', 'Spare wheel and tools', 42), ('WINDOWS_MIRRORS', 'ELECTRICAL', 'Power windows and mirrors', 51),
                 ('WARNING_LIGHTS', 'ELECTRICAL', 'Warning lights on the dashboard', 52), ('HORN_WIPERS', 'ELECTRICAL', 'Horn and wipers', 53),
                 ('SERVICE_HISTORY', 'HISTORY', 'Service history', 61), ('ODOMETER', 'HISTORY', 'Odometer reading looks genuine', 62),
                 ('KEYS', 'HISTORY', 'Both keys available', 63), ('ACCIDENT', 'HISTORY', 'Accident history (insurance claims)', 64)
               ) as point(code, category, label, sort_order)));
end;
$$;
revoke all on function public.get_exchange_settings() from public, anon;
grant execute on function public.get_exchange_settings() to authenticated;

-- ------------------------------------------------------------------ dashboard
create or replace function public.get_exchange_dashboard(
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
  organization uuid := app_private.exchange_actor_org('exchange.manage');
  lead boolean := app_private.is_exchange_lead(organization);
  scope_branch_ids uuid[] := app_private.exchange_branch_ids(organization);
  from_date date;
  to_date date;
  period_from timestamptz;
  period_to timestamptz;
  today date;
  month_start timestamptz;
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
  today := (now() at time zone target_timezone)::date;
  from_date := coalesce(target_from_date, (date_trunc('month', now() at time zone target_timezone) - interval '2 months')::date);
  to_date := coalesce(target_to_date, today);
  if from_date > to_date or to_date - from_date > 400 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_PERIOD';
  end if;
  period_from := from_date::timestamp at time zone target_timezone;
  period_to := (to_date + 1)::timestamp at time zone target_timezone;
  month_start := date_trunc('month', now() at time zone target_timezone) at time zone target_timezone;

  with cases as materialized (
    select case_row.id, case_row.status, case_row.case_number, case_row.assigned_user_id, case_row.created_at,
      case_row.inspection_at, case_row.inspected_at, case_row.offered_at, case_row.decided_at, case_row.picked_up_at,
      case_row.completed_at, case_row.offer_approval, case_row.offer_valid_until,
      case_row.customer_expected_value, case_row.proposed_value, case_row.offered_value, case_row.accepted_value,
      case_row.rc_transfer_submitted_on,
      customer_row.full_name as customer_name, vehicle_row.brand,
      app_private.exchange_vehicle_label(case_row) as vehicle,
      app_private.exchange_case_attention(case_row, target_timezone) as attention,
      cardinality(app_private.exchange_papers_missing(case_row, 'TRANSFER')) as papers_missing
    from public.exchange_cases case_row
    join public.customers customer_row on customer_row.id = case_row.customer_id
    left join public.customer_vehicles vehicle_row on vehicle_row.id = case_row.vehicle_id
    where case_row.organization_id = organization and case_row.deleted_at is null and case_row.status <> 'DRAFT'
      and case_row.branch_id = any(scope_branch_ids)
  ), live as materialized (
    select * from cases where status in ('REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED', 'PICKED_UP')
  ), period_cases as materialized (
    select * from cases where created_at >= period_from and created_at < period_to
  ), decided as materialized (
    select * from cases where decided_at >= period_from and decided_at < period_to and status in ('ACCEPTED', 'PICKED_UP', 'COMPLETED', 'REJECTED')
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', from_date, 'to', to_date),
    'is_lead', lead,
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name)
                          from public.branches where id = any(app_private.exchange_branch_ids(organization))), '[]'::jsonb),
    'kpis', jsonb_build_object(
      'open', (select count(*) from live),
      'mine_open', (select count(*) from live where assigned_user_id = auth.uid()),
      'new_requests', (select count(*) from live where status = 'REQUESTED'),
      'unassigned', (select count(*) from live where assigned_user_id is null),
      'inspections_today', (select count(*) from live where status = 'INSPECTION_SCHEDULED' and inspected_at is null
                              and (inspection_at at time zone target_timezone)::date = today),
      'to_price', (select count(*) from live where (status = 'INSPECTION_SCHEDULED' and inspected_at is not null)
                                              or (status = 'EVALUATED' and offer_approval <> 'PENDING')),
      'awaiting_approval', (select count(*) from live where status = 'EVALUATED' and offer_approval = 'PENDING'),
      'offers_out', (select count(*) from live where status = 'OFFERED'),
      'offers_expiring', (select count(*) from live where status = 'OFFERED' and offer_valid_until <= today + 2),
      'to_pick_up', (select count(*) from live where status = 'ACCEPTED'),
      'papers_pending', (select count(*) from live where status = 'PICKED_UP' and papers_missing > 0),
      'rc_pending', (select count(*) from live where status = 'PICKED_UP'),
      'completed_month', (select count(*) from cases where status = 'COMPLETED' and completed_at >= month_start),
      'needs_action', (select count(*) from live where attention is not null),
      'conversion_pct', (select case when count(*) = 0 then null
                                     else round(100.0 * count(*) filter (where status <> 'REJECTED') / count(*)) end from decided),
      'avg_gap_pct', (select round(avg(100.0 * (customer_expected_value - offered_value) / nullif(customer_expected_value, 0))::numeric, 1)
                      from cases where offered_at >= period_from and offered_at < period_to
                        and customer_expected_value > 0 and offered_value is not null),
      'avg_days_to_offer', (select round(avg(extract(epoch from offered_at - created_at) / 86400)::numeric, 1)
                            from cases where offered_at >= period_from and offered_at < period_to),
      'accepted_value', (select coalesce(sum(accepted_value), 0) from decided where status <> 'REJECTED')),
    'attention', coalesce((
      select jsonb_agg(item order by item ->> 'sort')
      from (
        select jsonb_build_object('id', live.id, 'case_number', live.case_number,
          'customer_name', live.customer_name, 'vehicle', live.vehicle, 'status', live.status,
          'reason', live.attention,
          'assigned_user_name', (select full_name from public.profiles where id = live.assigned_user_id),
          'sort', coalesce(to_char(live.inspection_at at time zone target_timezone, 'YYYYMMDDHH24MI'),
                           to_char(live.offer_valid_until, 'YYYYMMDD') || '9999', '999999999999') || live.id) as item
        from live
        where live.attention is not null
          and (lead or live.assigned_user_id = auth.uid() or live.assigned_user_id is null)
        order by coalesce(live.inspection_at, live.offer_valid_until::timestamptz) nulls last, live.created_at
        limit 8) attention_rows), '[]'::jsonb),
    'inspections', coalesce((
      select jsonb_agg(jsonb_build_object('id', live.id, 'case_number', live.case_number, 'customer_name', live.customer_name,
          'vehicle', live.vehicle, 'inspection_at', live.inspection_at,
          'assigned_user_name', (select full_name from public.profiles where id = live.assigned_user_id))
        order by live.inspection_at)
      from live where live.status = 'INSPECTION_SCHEDULED' and live.inspected_at is null
        and (live.inspection_at at time zone target_timezone)::date between today and today + 1), '[]'::jsonb),
    'funnel', jsonb_build_array(
      jsonb_build_object('stage', 'Requested', 'value', (select count(*) from period_cases)),
      jsonb_build_object('stage', 'Inspected', 'value', (select count(*) from period_cases where inspected_at is not null
                                                             or status in ('EVALUATED', 'OFFERED', 'ACCEPTED', 'PICKED_UP', 'COMPLETED'))),
      jsonb_build_object('stage', 'Offered', 'value', (select count(*) from period_cases where offered_at is not null
                                                           or status in ('OFFERED', 'ACCEPTED', 'PICKED_UP', 'COMPLETED'))),
      jsonb_build_object('stage', 'Accepted', 'value', (select count(*) from period_cases where status in ('ACCEPTED', 'PICKED_UP', 'COMPLETED'))),
      jsonb_build_object('stage', 'Picked up', 'value', (select count(*) from period_cases where status in ('PICKED_UP', 'COMPLETED'))),
      jsonb_build_object('stage', 'Transferred', 'value', (select count(*) from period_cases where status = 'COMPLETED'))),
    'by_brand', coalesce((
      select jsonb_agg(jsonb_build_object('brand', brand, 'requests', requests, 'accepted', accepted) order by requests desc, brand)
      from (select coalesce(nullif(btrim(brand), ''), 'Unknown') as brand, count(*) as requests,
                   count(*) filter (where status in ('ACCEPTED', 'PICKED_UP', 'COMPLETED')) as accepted
            from period_cases group by 1 order by 2 desc, 1 limit 8) brands), '[]'::jsonb),
    'weekly', coalesce((
      select jsonb_agg(jsonb_build_object('week', week_start, 'offers', offers, 'accepted', accepted) order by week_start)
      from (
        select weeks.week_start::date as week_start,
          (select count(*) from cases where offered_at >= weeks.week_start::timestamp at time zone target_timezone
             and offered_at < (weeks.week_start + interval '7 days')::timestamp at time zone target_timezone) as offers,
          (select count(*) from cases where status in ('ACCEPTED', 'PICKED_UP', 'COMPLETED')
             and decided_at >= weeks.week_start::timestamp at time zone target_timezone
             and decided_at < (weeks.week_start + interval '7 days')::timestamp at time zone target_timezone) as accepted
        from generate_series(date_trunc('week', from_date::timestamp), to_date::timestamp, interval '7 days') as weeks(week_start)
      ) week_rows), '[]'::jsonb),
    'status_counts', (select coalesce(jsonb_object_agg(status, total), '{}'::jsonb)
                      from (select status, count(*) as total from cases group by status) counts),
    'team', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('user_id', person, 'name', (select full_name from public.profiles where id = person),
        'open', (select count(*) from live where assigned_user_id = person),
        'needs_action', (select count(*) from live where assigned_user_id = person and attention is not null),
        'accepted', (select count(*) from decided where assigned_user_id = person and status <> 'REJECTED'))
        order by (select full_name from public.profiles where id = person))
      from (select distinct person from public.branches branch_row,
              lateral app_private.exchange_desk_users(organization, branch_row.id) person
            where branch_row.id = any(scope_branch_ids)) people), '[]'::jsonb) end
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_exchange_dashboard(date, date, uuid, text) from public, anon;
grant execute on function public.get_exchange_dashboard(date, date, uuid, text) to authenticated;

-- ------------------------------------------------------------------ Sales: my exchanges
-- The exchanges of the leads and bookings the caller can see, newest first, with the offer.
create or replace function public.get_sales_exchange_page(
  target_view text default 'OPEN',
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
  organization uuid := app_private.exchange_actor_org('exchange.view');
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  search_compact text;
  result jsonb;
begin
  if target_view not in ('OPEN', 'OFFERED', 'ACCEPTED', 'DONE', 'CLOSED', 'ALL')
     or page_number < 1 or page_size not in (25, 50, 100) or char_length(coalesce(search_value, '')) > 160 then
    raise exception using errcode = '22023', message = 'INVALID_EXCHANGE_QUERY';
  end if;
  search_compact := upper(regexp_replace(coalesce(search_value, ''), '[\s\-.]', '', 'g'));
  with visible as materialized (
    select case_row.*, customer_row.full_name as customer_name, customer_row.primary_phone as customer_phone,
      vehicle_row.registration, booking_row.booking_number,
      app_private.exchange_vehicle_label(case_row) as vehicle_label,
      app_private.exchange_stage(case_row) as stage
    from public.exchange_cases case_row
    join public.customers customer_row on customer_row.id = case_row.customer_id
    left join public.customer_vehicles vehicle_row on vehicle_row.id = case_row.vehicle_id
    left join public.bookings booking_row on booking_row.id = case_row.booking_id
    where case_row.organization_id = organization and case_row.deleted_at is null
      and app_private.can_see_exchange_through_sales(case_row)
      and (search_value is null or case_row.case_number ilike '%' || search_value || '%'
           or customer_row.full_name ilike '%' || search_value || '%'
           or coalesce(booking_row.booking_number, '') ilike '%' || search_value || '%'
           or (char_length(search_compact) >= 3 and upper(replace(coalesce(vehicle_row.registration, ''), ' ', '')) like '%' || search_compact || '%'))
  ), viewed as materialized (
    select * from visible
    where case target_view
      when 'OPEN' then status in ('DRAFT', 'REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED')
      when 'OFFERED' then status = 'OFFERED'
      when 'ACCEPTED' then status = 'ACCEPTED'
      when 'DONE' then status in ('PICKED_UP', 'COMPLETED')
      when 'CLOSED' then status in ('REJECTED', 'CANCELLED')
      else true end
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'view_counts', jsonb_build_object(
      'OPEN', (select count(*) from visible where status in ('DRAFT', 'REQUESTED', 'INSPECTION_SCHEDULED', 'EVALUATED', 'OFFERED', 'ACCEPTED')),
      'OFFERED', (select count(*) from visible where status = 'OFFERED'),
      'ACCEPTED', (select count(*) from visible where status = 'ACCEPTED'),
      'DONE', (select count(*) from visible where status in ('PICKED_UP', 'COMPLETED')),
      'CLOSED', (select count(*) from visible where status in ('REJECTED', 'CANCELLED')),
      'ALL', (select count(*) from visible)),
    'can_request', app_private.has_permission(organization, 'exchange.request'),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('id', page_rows.id, 'case_number', page_rows.case_number, 'status', page_rows.status,
        'version', page_rows.version, 'stage', page_rows.stage,
        'customer_id', page_rows.customer_id, 'customer_name', page_rows.customer_name, 'customer_phone', page_rows.customer_phone,
        'lead_id', page_rows.lead_id, 'booking_id', page_rows.booking_id, 'booking_number', page_rows.booking_number,
        'vehicle', page_rows.vehicle_label, 'registration', page_rows.registration,
        'expected_value', page_rows.customer_expected_value,
        'offered_value', case when page_rows.status in ('OFFERED', 'ACCEPTED', 'PICKED_UP', 'COMPLETED', 'REJECTED') then page_rows.offered_value end,
        'agreed_value', page_rows.accepted_value, 'offer_valid_until', page_rows.offer_valid_until,
        'inspection_at', page_rows.inspection_at, 'credit_amount', page_rows.credit_amount,
        'assigned_user_name', (select full_name from public.profiles where id = page_rows.assigned_user_id),
        'close_reason', coalesce(page_rows.rejection_reason, page_rows.close_reason),
        'created_at', page_rows.created_at, 'updated_at', page_rows.updated_at) order by page_rows.updated_at desc, page_rows.id)
      from (select * from viewed order by updated_at desc, id
            limit page_size offset (page_number - 1) * page_size) page_rows), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_sales_exchange_page(text, text, integer, integer) from public, anon;
grant execute on function public.get_sales_exchange_page(text, text, integer, integer) to authenticated;
