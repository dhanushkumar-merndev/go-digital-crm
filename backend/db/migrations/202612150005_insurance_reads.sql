-- Insurance desk reads (owner plan 2026-12-15): the case list, one case, the dashboard, insurers,
-- covers and checklist settings, the people a case can be given to, and renewals.
--
-- Every read needs insurance.view and returns only branches in the caller's scope (resolved once
-- per call). Payout figures are returned only to Insurance Manager-level people.

create or replace function app_private.insurance_branch_ids(target_organization_id uuid)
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
revoke all on function app_private.insurance_branch_ids(uuid) from public, anon, authenticated;

-- The car on order: chassis and engine from the stock unit allocated to the booking.
create or replace function app_private.insurance_booking_car(target_booking_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('stock_unit_id', unit_row.id, 'vin', unit_row.vin,
    'chassis_number', unit_row.chassis_number, 'engine_number', unit_row.engine_number,
    'color', unit_row.color)
  from public.stock_allocations allocation_row
  join public.stock_units unit_row on unit_row.id = allocation_row.stock_unit_id
  where allocation_row.booking_id = target_booking_id and allocation_row.status = 'ALLOCATED'
  order by allocation_row.allocated_at desc nulls last
  limit 1;
$$;
revoke all on function app_private.insurance_booking_car(uuid) from public, anon, authenticated;

-- The bank financing the car, once Finance has a loan approved (it must be on the policy).
create or replace function app_private.insurance_loan_bank(target_booking_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(nullif(btrim(finance_row.hypothecation_bank), ''),
    (select application_row.lender_name from public.finance_applications application_row
     where application_row.id = finance_row.chosen_application_id))
  from public.finance_cases finance_row
  where finance_row.booking_id = target_booking_id and finance_row.deleted_at is null
    and finance_row.status in ('APPROVED', 'DO_RECEIVED', 'DISBURSED')
  limit 1;
$$;
revoke all on function app_private.insurance_loan_bank(uuid) from public, anon, authenticated;

-- A policy is issued, there is a loan, and the bank is not on the policy yet.
create or replace function app_private.insurance_hypothecation_pending(case_row public.insurance_cases)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case_row.status in ('POLICY_ISSUED', 'OWN_POLICY')
    and not case_row.hypothecation_on_policy
    and app_private.insurance_loan_bank(case_row.booking_id) is not null
    and not exists (select 1 from public.insurance_endorsements endorsement_row
                    where endorsement_row.insurance_case_id = case_row.id
                      and endorsement_row.endorsement_type = 'HYPOTHECATION'
                      and endorsement_row.status = 'DONE');
$$;
revoke all on function app_private.insurance_hypothecation_pending(public.insurance_cases) from public, anon, authenticated;

-- Why a case needs someone now, in words; null when it does not.
create or replace function app_private.insurance_case_attention(
  case_row public.insurance_cases, expected_delivery date, docs_rejected integer, quotes_expired boolean,
  hypothecation_pending boolean
)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when case_row.status = 'CANCELLED' then null
    when case_row.status in ('POLICY_ISSUED', 'OWN_POLICY') then
      case when hypothecation_pending then 'Loan bank not on the policy' end
    when docs_rejected > 0 then docs_rejected || case when docs_rejected = 1 then ' document' else ' documents' end || ' rejected'
    when expected_delivery is not null and expected_delivery <= current_date + 7 then
      case when expected_delivery < current_date then 'Delivery date passed, not insured'
           else 'Delivery on ' || to_char(expected_delivery, 'DD Mon') || ', not insured' end
    when case_row.status = 'QUOTE_SHARED' and quotes_expired then 'Quotes expired'
    when case_row.next_followup_at is not null and case_row.next_followup_at < now() then 'Follow-up overdue'
    when case_row.assigned_user_id is null then 'Not taken yet'
    when case_row.due_at is not null and case_row.due_at < now() then 'Overdue'
    when case_row.status = 'QUOTE_SHARED'
         and coalesce(case_row.last_activity_at, case_row.updated_at) < now() - interval '3 days'
      then 'No reply for 3 days'
    else null
  end;
$$;
revoke all on function app_private.insurance_case_attention(public.insurance_cases, date, integer, boolean, boolean) from public, anon, authenticated;

-- ------------------------------------------------------------------ case list
create or replace function public.get_insurance_case_page(
  target_view text default 'ALL',
  target_branch_id uuid default null,
  target_insurer_id uuid default null,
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
  organization uuid := app_private.insurance_actor_org('insurance.view');
  branch_ids uuid[];
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  search_digits text;
  month_start timestamptz;
  result jsonb;
begin
  if target_view not in ('MINE', 'UNASSIGNED', 'ATTENTION', 'QUOTES', 'WAITING', 'PROPOSAL', 'ISSUED',
                         'OWN', 'CLOSED', 'OPEN', 'ALL')
     or target_sort not in ('action:asc', 'updated:desc', 'created:desc', 'created:asc', 'delivery:asc', 'premium:desc')
     or page_number < 1 or page_size not in (25, 50, 100)
     or (target_from_date is not null and target_to_date is not null and target_from_date > target_to_date)
     or char_length(coalesce(search_value, '')) > 160 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_QUERY';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  branch_ids := app_private.insurance_branch_ids(organization);
  if target_branch_id is not null then
    if not target_branch_id = any(branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    branch_ids := array[target_branch_id];
  end if;
  search_digits := regexp_replace(coalesce(search_value, ''), '\D', '', 'g');
  month_start := date_trunc('month', now() at time zone target_timezone) at time zone target_timezone;

  with scoped as materialized (
    select case_row.*, booking_row.booking_number, booking_row.expected_delivery_date,
      booking_row.lead_id, booking_row.status as booking_status,
      booking_row.assigned_user_id as consultant_id, booking_row.variant_id,
      customer_row.full_name as customer_name, customer_row.primary_phone as customer_phone,
      docs.total as docs_total, docs.done as docs_done, docs.rejected as docs_rejected,
      quotes.quote_count, quotes.insurer_names, quotes.insurer_ids,
      coalesce(quotes.all_expired, false) as quotes_expired,
      app_private.insurance_hypothecation_pending(case_row) as hypothecation_pending
    from public.insurance_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    join public.customers customer_row on customer_row.id = case_row.customer_id
    left join lateral (
      select count(*) filter (where document_row.required)::int as total,
        count(*) filter (where document_row.required and document_row.status in ('RECEIVED', 'VERIFIED'))::int as done,
        count(*) filter (where document_row.status = 'REJECTED')::int as rejected
      from public.insurance_case_documents document_row
      where document_row.insurance_case_id = case_row.id and document_row.superseded_at is null
    ) docs on true
    left join lateral (
      select count(*) filter (where quote_row.status <> 'WITHDRAWN')::int as quote_count,
        string_agg(distinct quote_row.insurer_name, ', ') filter (where quote_row.status <> 'WITHDRAWN') as insurer_names,
        array_agg(quote_row.insurer_id) filter (where quote_row.insurer_id is not null) as insurer_ids,
        bool_and(quote_row.valid_until is not null and quote_row.valid_until < current_date)
          filter (where quote_row.status = 'ACTIVE') as all_expired
      from public.insurance_quotes quote_row
      where quote_row.insurance_case_id = case_row.id
    ) quotes on true
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(branch_ids)
  ), annotated as materialized (
    select scoped.*,
      app_private.insurance_case_attention(
        (select c from public.insurance_cases c where c.id = scoped.id),
        scoped.expected_delivery_date, scoped.docs_rejected, scoped.quotes_expired,
        scoped.hypothecation_pending) as attention
    from scoped
  ), filtered as materialized (
    select annotated.* from annotated
    where (target_insurer_id is null or annotated.insurer_id = target_insurer_id
           or target_insurer_id = any(coalesce(annotated.insurer_ids, '{}')))
      and (target_assignee is null or annotated.assigned_user_id = target_assignee)
      and (target_from_date is null or (annotated.created_at at time zone target_timezone)::date >= target_from_date)
      and (target_to_date is null or (annotated.created_at at time zone target_timezone)::date <= target_to_date)
      and (search_value is null
           or annotated.booking_number ilike '%' || search_value || '%'
           or annotated.customer_name ilike '%' || search_value || '%'
           or (char_length(search_digits) >= 4 and annotated.customer_phone ilike '%' || search_digits || '%')
           or coalesce(annotated.policy_number, '') ilike '%' || search_value || '%'
           or coalesce(annotated.proposal_number, '') ilike '%' || search_value || '%'
           or coalesce(annotated.chassis_number, '') ilike '%' || search_value || '%')
  ), viewed as materialized (
    select filtered.* from filtered
    where case target_view
      when 'MINE' then filtered.assigned_user_id = auth.uid() and filtered.status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')
      when 'UNASSIGNED' then filtered.assigned_user_id is null and filtered.status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')
      when 'ATTENTION' then filtered.attention is not null
      when 'QUOTES' then filtered.status = 'QUOTE_PENDING'
      when 'WAITING' then filtered.status = 'QUOTE_SHARED'
      when 'PROPOSAL' then filtered.status in ('CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED')
      when 'ISSUED' then filtered.status = 'POLICY_ISSUED'
      when 'OWN' then filtered.status = 'OWN_POLICY' or (filtered.own_policy and filtered.status <> 'CANCELLED')
      when 'CLOSED' then filtered.status = 'CANCELLED'
      when 'OPEN' then filtered.status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')
      else true end
  ), paged as (
    select viewed.* from viewed
    order by
      case when target_sort = 'action:asc' then (viewed.attention is null)::int end,
      case when target_sort = 'action:asc' then coalesce(least(viewed.next_followup_at, viewed.due_at), viewed.next_followup_at, viewed.due_at) end asc nulls last,
      case when target_sort = 'updated:desc' then viewed.updated_at end desc,
      case when target_sort = 'created:desc' then viewed.created_at end desc,
      case when target_sort = 'created:asc' then viewed.created_at end asc,
      case when target_sort = 'delivery:asc' then viewed.expected_delivery_date end asc nulls last,
      case when target_sort = 'premium:desc' then coalesce(viewed.total_premium, viewed.quoted_premium) end desc nulls last,
      viewed.created_at desc, viewed.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'view_counts', jsonb_build_object(
      'MINE', (select count(*) from filtered where assigned_user_id = auth.uid() and status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')),
      'UNASSIGNED', (select count(*) from filtered where assigned_user_id is null and status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')),
      'ATTENTION', (select count(*) from filtered where attention is not null),
      'QUOTES', (select count(*) from filtered where status = 'QUOTE_PENDING'),
      'WAITING', (select count(*) from filtered where status = 'QUOTE_SHARED'),
      'PROPOSAL', (select count(*) from filtered where status in ('CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED')),
      'ISSUED', (select count(*) from filtered where status = 'POLICY_ISSUED'),
      'OWN', (select count(*) from filtered where status = 'OWN_POLICY' or (own_policy and status <> 'CANCELLED')),
      'CLOSED', (select count(*) from filtered where status = 'CANCELLED'),
      'OPEN', (select count(*) from filtered where status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')),
      'ALL', (select count(*) from filtered)),
    'kpis', jsonb_build_object(
      'open', (select count(*) from scoped where status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')),
      'quotes_to_send', (select count(*) from scoped where status = 'QUOTE_PENDING'),
      'waiting_customer', (select count(*) from scoped where status = 'QUOTE_SHARED'),
      'proposal', (select count(*) from scoped where status in ('CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED')),
      'due_before_delivery', (select count(*) from scoped where status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')
                                and expected_delivery_date is not null and expected_delivery_date <= current_date + 7),
      'issued_month', (select count(*) from scoped where status = 'POLICY_ISSUED' and coalesce(issued_at, updated_at) >= month_start),
      'issued_month_premium', (select coalesce(sum(coalesce(total_premium, quoted_premium)), 0) from scoped
                               where status = 'POLICY_ISSUED' and coalesce(issued_at, updated_at) >= month_start)),
    'is_lead', app_private.is_insurance_lead(organization),
    'can_manage', app_private.has_permission(organization, 'insurance.manage'),
    'viewer_id', auth.uid(),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name) order by branch_row.name)
                          from public.branches branch_row
                          where branch_row.id = any(app_private.insurance_branch_ids(organization))), '[]'::jsonb),
    'insurers', coalesce((select jsonb_agg(jsonb_build_object('id', insurer_row.id, 'name', insurer_row.name) order by insurer_row.name)
                          from public.insurance_insurers insurer_row
                          where insurer_row.organization_id = organization and insurer_row.deleted_at is null), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'status', paged.status, 'version', paged.version, 'priority', paged.priority,
        'case_number', 'INS-' || paged.booking_number,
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
        'buyer_type', paged.buyer_type, 'own_policy', paged.own_policy,
        -- Until the customer chooses, the insurers that quoted; the old desk left a stale name.
        'insurer', case when paged.status in ('CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED', 'POLICY_ISSUED', 'OWN_POLICY')
                        then coalesce(paged.insurer, paged.insurer_names) else paged.insurer_names end,
        'quote_count', coalesce(paged.quote_count, 0),
        'premium', coalesce(paged.total_premium, paged.quoted_premium),
        'policy_number', paged.policy_number, 'od_end', paged.od_end,
        'docs_total', coalesce(paged.docs_total, 0), 'docs_done', coalesce(paged.docs_done, 0),
        'docs_rejected', coalesce(paged.docs_rejected, 0),
        'assigned_user_id', paged.assigned_user_id,
        'assigned_user_name', (select full_name from public.profiles where id = paged.assigned_user_id),
        'due_at', paged.due_at, 'next_followup_at', paged.next_followup_at,
        'attention', paged.attention,
        'insured', paged.status in ('POLICY_ISSUED', 'OWN_POLICY'),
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
revoke all on function public.get_insurance_case_page(text, uuid, uuid, uuid, text, date, date, text, integer, integer, text) from public, anon;
grant execute on function public.get_insurance_case_page(text, uuid, uuid, uuid, text, date, date, text, integer, integer, text) to authenticated;

-- ------------------------------------------------------------------ one case
create or replace function app_private.insurance_case_json(target_case_id uuid, include_payout boolean)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', case_row.id, 'organization_id', case_row.organization_id, 'status', case_row.status,
    'version', case_row.version, 'priority', case_row.priority,
    'case_number', 'INS-' || booking_row.booking_number,
    'branch_id', case_row.branch_id, 'branch_name', branch_row.name,
    'assigned_user_id', case_row.assigned_user_id, 'assigned_user_name', assignee_row.full_name,
    'claimed_at', case_row.claimed_at,
    'due_at', case_row.due_at, 'next_followup_at', case_row.next_followup_at,
    'followup_note', case_row.followup_note, 'notes', case_row.notes,
    'documents_requested_at', case_row.documents_requested_at,
    'created_at', case_row.created_at, 'updated_at', case_row.updated_at,
    'close_reason', case_row.close_reason, 'closed_at', case_row.closed_at,
    'insured', case_row.status in ('POLICY_ISSUED', 'OWN_POLICY'),
    'buyer_type', case_row.buyer_type, 'own_policy', case_row.own_policy,
    'booking', jsonb_build_object(
      'id', booking_row.id, 'booking_number', booking_row.booking_number, 'status', booking_row.status,
      'total_value', booking_row.total_value,
      'expected_delivery_date', booking_row.expected_delivery_date, 'lead_id', booking_row.lead_id,
      'created_at', booking_row.created_at, 'color', booking_row.color,
      'exchange_required', booking_row.exchange_required,
      'consultant_id', booking_row.assigned_user_id, 'consultant_name', consultant_row.full_name,
      'vehicle', (select model_row.name || ' ' || variant_row.name from public.vehicle_variants variant_row
                  join public.vehicle_models model_row on model_row.id = variant_row.model_id
                  where variant_row.id = booking_row.variant_id)),
    'customer', jsonb_build_object(
      'id', customer_row.id, 'name', customer_row.full_name, 'phone', customer_row.primary_phone,
      'email', customer_row.primary_email),
    'car', jsonb_build_object(
      'allocated', app_private.insurance_booking_car(booking_row.id),
      'chassis_number', case_row.chassis_number, 'engine_number', case_row.engine_number),
    'loan', jsonb_build_object(
      'bank', app_private.insurance_loan_bank(booking_row.id),
      'finance_status', (select finance_row.status from public.finance_cases finance_row
                         where finance_row.booking_id = booking_row.id and finance_row.deleted_at is null limit 1),
      'on_policy', case_row.hypothecation_on_policy, 'policy_bank', case_row.hypothecation_bank,
      'pending', app_private.insurance_hypothecation_pending(case_row)),
    'quoted_premium', case_row.quoted_premium,
    'chosen_quote_id', case_row.chosen_quote_id,
    'covers', to_jsonb(case_row.covers),
    'option_form', jsonb_build_object('at', case_row.option_form_at, 'file_id', case_row.option_form_file_id,
      'cis_given_at', case_row.cis_given_at),
    'kyc_reference', case_row.kyc_reference,
    'ncb', jsonb_build_object('percent', case_row.ncb_percent, 'source', case_row.ncb_source,
      'previous_insurer', case_row.previous_insurer, 'previous_policy_number', case_row.previous_policy_number),
    'premium', jsonb_build_object('idv', case_row.idv, 'od', case_row.od_premium, 'tp', case_row.tp_premium,
      'pa', case_row.pa_premium, 'addons', case_row.addon_premium, 'gst', case_row.gst_amount,
      'total', case_row.total_premium),
    'payment', jsonb_build_object('amount', case_row.premium_paid_amount, 'mode', case_row.premium_payment_mode,
      'reference', case_row.premium_payment_reference, 'paid_at', case_row.premium_paid_at),
    'proposal', jsonb_build_object('number', case_row.proposal_number, 'submitted_at', case_row.proposal_submitted_at,
      'cover_note_number', case_row.cover_note_number),
    'policy', jsonb_build_object('insurer_id', case_row.insurer_id, 'insurer', case_row.insurer,
      'number', case_row.policy_number, 'start', case_row.policy_start, 'od_end', case_row.od_end,
      'tp_end', case_row.tp_end, 'file_id', case_row.policy_file_id, 'issued_at', case_row.issued_at,
      'file_name', (select original_file_name from public.object_files where id = case_row.policy_file_id)),
    'settings', (select jsonb_build_object('tp_term_years', settings_row.tp_term_years,
                   'od_term_years', settings_row.od_term_years, 'renewal_window_days', settings_row.renewal_window_days)
                 from public.insurance_settings settings_row where settings_row.organization_id = case_row.organization_id),
    'cover_options', coalesce((
      select jsonb_agg(jsonb_build_object('code', option_row.code, 'name', option_row.name, 'kind', option_row.kind,
        'mandatory', option_row.mandatory, 'description', option_row.description)
        order by option_row.sort_order, option_row.name)
      from public.insurance_cover_options option_row
      where option_row.organization_id = case_row.organization_id and option_row.active), '[]'::jsonb),
    'payout', case when include_payout then (
      select jsonb_build_object('percent', payout_row.payout_percent, 'expected', payout_row.payout_expected,
        'received', payout_row.payout_received, 'received_at', payout_row.payout_received_at,
        'reference', payout_row.payout_reference,
        'insurer_percent', (select payout_percent from public.insurance_insurer_payouts where insurer_id = case_row.insurer_id))
      from (select 1) one left join public.insurance_case_payouts payout_row on payout_row.insurance_case_id = case_row.id) end,
    'documents', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', document_row.id, 'document_type', document_row.document_type,
        'doc_group', document_row.doc_group, 'required', document_row.required,
        'status', document_row.status, 'version', document_row.version,
        'object_file_id', document_row.object_file_id, 'file_name', file_row.original_file_name,
        'mime_type', file_row.mime_type, 'seen_offline', document_row.seen_offline,
        'reject_reason', document_row.reject_reason,
        'uploaded_at', document_row.uploaded_at, 'uploaded_by_name', uploader_row.full_name,
        'verified_at', document_row.verified_at, 'verified_by_name', verifier_row.full_name)
        order by document_row.doc_group, document_row.sort_order, document_row.document_type)
      from public.insurance_case_documents document_row
      left join public.object_files file_row on file_row.id = document_row.object_file_id
      left join public.profiles uploader_row on uploader_row.id = document_row.uploaded_by
      left join public.profiles verifier_row on verifier_row.id = document_row.verified_by
      where document_row.insurance_case_id = case_row.id and document_row.superseded_at is null
    ), '[]'::jsonb),
    'quotes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', quote_row.id, 'insurer_id', quote_row.insurer_id, 'insurer_name', quote_row.insurer_name,
        'quote_reference', quote_row.quote_reference, 'idv', quote_row.idv,
        'od_premium', quote_row.od_premium, 'tp_premium', quote_row.tp_premium,
        'pa_premium', quote_row.pa_premium, 'addon_premium', quote_row.addon_premium,
        'addons', quote_row.addons, 'ncb_percent', quote_row.ncb_percent,
        'discount_amount', quote_row.discount_amount, 'gst_amount', quote_row.gst_amount,
        'total_premium', quote_row.total_premium, 'valid_until', quote_row.valid_until,
        'expired', quote_row.valid_until is not null and quote_row.valid_until < current_date,
        'status', quote_row.status, 'shared_at', quote_row.shared_at, 'version', quote_row.version,
        'created_at', quote_row.created_at,
        'chosen', quote_row.id is not distinct from case_row.chosen_quote_id)
        order by quote_row.status = 'WITHDRAWN', quote_row.total_premium, quote_row.id)
      from public.insurance_quotes quote_row
      where quote_row.insurance_case_id = case_row.id
    ), '[]'::jsonb),
    'endorsements', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', endorsement_row.id, 'endorsement_type', endorsement_row.endorsement_type,
        'details', endorsement_row.details, 'status', endorsement_row.status,
        'endorsement_number', endorsement_row.endorsement_number, 'file_id', endorsement_row.file_id,
        'file_name', (select original_file_name from public.object_files where id = endorsement_row.file_id),
        'requested_at', endorsement_row.requested_at,
        'requested_by_name', (select full_name from public.profiles where id = endorsement_row.requested_by),
        'completed_at', endorsement_row.completed_at, 'version', endorsement_row.version)
        order by endorsement_row.requested_at desc)
      from public.insurance_endorsements endorsement_row
      where endorsement_row.insurance_case_id = case_row.id
    ), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object('id', event_row.id, 'event', event_row.event,
        'from_status', event_row.from_status, 'to_status', event_row.to_status, 'note', event_row.note,
        'metadata', case when include_payout then event_row.metadata else event_row.metadata - 'payout' end,
        'created_at', event_row.created_at, 'actor_name', actor_row.full_name)
        order by event_row.created_at desc, event_row.id)
      from public.insurance_case_events event_row
      left join public.profiles actor_row on actor_row.id = event_row.actor_id
      where event_row.insurance_case_id = case_row.id
        and (include_payout or event_row.event <> 'payout_recorded')
    ), '[]'::jsonb)
  )
  from public.insurance_cases case_row
  join public.bookings booking_row on booking_row.id = case_row.booking_id
  join public.customers customer_row on customer_row.id = case_row.customer_id
  join public.branches branch_row on branch_row.id = case_row.branch_id
  left join public.profiles assignee_row on assignee_row.id = case_row.assigned_user_id
  left join public.profiles consultant_row on consultant_row.id = booking_row.assigned_user_id
  where case_row.id = target_case_id;
$$;
revoke all on function app_private.insurance_case_json(uuid, boolean) from public, anon, authenticated;

create or replace function public.get_insurance_case_detail(target_case_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.view');
  case_row public.insurance_cases%rowtype;
  lead boolean := app_private.is_insurance_lead(organization);
  can_manage boolean := app_private.has_permission(organization, 'insurance.manage');
begin
  select * into case_row from public.insurance_cases
  where id = target_case_id and organization_id = organization and deleted_at is null;
  if not found or not app_private.can_access_branch(organization, case_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'INSURANCE_CASE_NOT_FOUND';
  end if;
  return app_private.insurance_case_json(case_row.id, lead) || jsonb_build_object(
    'permissions', jsonb_build_object(
      'is_lead', lead,
      'can_work', can_manage and (lead or case_row.assigned_user_id = auth.uid()),
      'can_take', can_manage and case_row.assigned_user_id is null and case_row.status <> 'CANCELLED',
      'can_upload', app_private.has_permission(organization, 'document.upload'),
      'can_download', app_private.has_permission(organization, 'document.download')));
end;
$$;
revoke all on function public.get_insurance_case_detail(uuid) from public, anon;
grant execute on function public.get_insurance_case_detail(uuid) to authenticated;

-- People a case can be given to: active Insurance Managers and Executives covering its branch.
create or replace function public.get_insurance_assignees(target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.view');
  scope_branch_ids uuid[] := app_private.insurance_branch_ids(organization);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', profile_row.id, 'name', profile_row.full_name,
      'role', (select role_row.name from public.user_role_assignments assignment_row
               join public.roles role_row on role_row.id = assignment_row.role_id
               where assignment_row.user_id = profile_row.id and assignment_row.active limit 1),
      'open_cases', (select count(*) from public.insurance_cases case_row
                     where case_row.organization_id = organization and case_row.assigned_user_id = profile_row.id
                       and case_row.deleted_at is null and case_row.branch_id = any(scope_branch_ids)
                       and case_row.status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')))
      order by profile_row.full_name)
    from public.profiles profile_row
    where profile_row.id in (
      select person from public.branches branch_row,
        lateral app_private.insurance_desk_users(organization, branch_row.id) person
      where branch_row.organization_id = organization
        and (target_branch_id is null or branch_row.id = target_branch_id)
        and branch_row.id = any(scope_branch_ids))
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_insurance_assignees(uuid) from public, anon;
grant execute on function public.get_insurance_assignees(uuid) to authenticated;

-- ------------------------------------------------------------------ insurers and settings
create or replace function public.get_insurance_insurers(include_inactive boolean default false)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.view');
  lead boolean := app_private.is_insurance_lead(organization);
  scope_branch_ids uuid[] := app_private.insurance_branch_ids(organization);
begin
  return jsonb_build_object(
    'is_lead', lead,
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name)
                          from public.branches where id = any(scope_branch_ids)), '[]'::jsonb),
    'addons', coalesce((select jsonb_agg(jsonb_build_object('code', code, 'name', name) order by sort_order)
                        from public.insurance_cover_options
                        where organization_id = organization and kind = 'ADDON' and active), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', insurer_row.id, 'name', insurer_row.name, 'insurer_type', insurer_row.insurer_type,
        'branch_ids', insurer_row.branch_ids,
        'branch_names', (select string_agg(name, ', ' order by name) from public.branches
                         where id = any(coalesce(insurer_row.branch_ids, '{}'))),
        'addons_offered', to_jsonb(insurer_row.addons_offered),
        'contact_name', insurer_row.contact_name, 'contact_phone', insurer_row.contact_phone,
        'contact_email', insurer_row.contact_email, 'notes', insurer_row.notes,
        'active', insurer_row.active, 'version', insurer_row.version,
        'payout_percent', case when lead then (select payout_percent from public.insurance_insurer_payouts
                                               where insurer_id = insurer_row.id) end,
        'quotes', stats.quotes, 'chosen', stats.chosen, 'policies', stats.policies,
        'premium', stats.premium,
        'win_rate', case when stats.quote_cases > 0 then round(stats.chosen * 100.0 / stats.quote_cases, 1) end,
        'avg_days_to_issue', stats.avg_days)
        order by insurer_row.active desc, insurer_row.name)
      from public.insurance_insurers insurer_row
      left join lateral (
        select
          (select count(*)::int from public.insurance_quotes quote_row
           join public.insurance_cases c on c.id = quote_row.insurance_case_id
           where quote_row.insurer_id = insurer_row.id and c.branch_id = any(scope_branch_ids)) as quotes,
          (select count(distinct quote_row.insurance_case_id)::int from public.insurance_quotes quote_row
           join public.insurance_cases c on c.id = quote_row.insurance_case_id
           where quote_row.insurer_id = insurer_row.id and c.branch_id = any(scope_branch_ids)
             and c.status in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED', 'CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED')) as quote_cases,
          (select count(*)::int from public.insurance_cases c
           where c.insurer_id = insurer_row.id and c.branch_id = any(scope_branch_ids) and c.deleted_at is null
             and c.status in ('CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED', 'POLICY_ISSUED')) as chosen,
          (select count(*)::int from public.insurance_cases c
           where c.insurer_id = insurer_row.id and c.branch_id = any(scope_branch_ids) and c.deleted_at is null
             and c.status = 'POLICY_ISSUED') as policies,
          (select coalesce(sum(coalesce(c.total_premium, c.quoted_premium)), 0) from public.insurance_cases c
           where c.insurer_id = insurer_row.id and c.branch_id = any(scope_branch_ids) and c.deleted_at is null
             and c.status = 'POLICY_ISSUED') as premium,
          (select round(avg(extract(epoch from c.issued_at - c.created_at) / 86400)::numeric, 1)
           from public.insurance_cases c
           where c.insurer_id = insurer_row.id and c.branch_id = any(scope_branch_ids) and c.deleted_at is null
             and c.status = 'POLICY_ISSUED' and c.issued_at is not null) as avg_days
      ) stats on true
      where insurer_row.organization_id = organization and insurer_row.deleted_at is null
        and (include_inactive or insurer_row.active)
        and (insurer_row.branch_ids is null or insurer_row.branch_ids && scope_branch_ids)
    ), '[]'::jsonb));
end;
$$;
revoke all on function public.get_insurance_insurers(boolean) from public, anon;
grant execute on function public.get_insurance_insurers(boolean) to authenticated;

-- Covers, add-ons, the document checklist and the policy terms.
create or replace function public.get_insurance_settings()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.view');
begin
  perform app_private.ensure_insurance_defaults(organization);
  return jsonb_build_object(
    'is_lead', app_private.is_insurance_lead(organization),
    'terms', (select jsonb_build_object('tp_term_years', tp_term_years, 'od_term_years', od_term_years,
                'renewal_window_days', renewal_window_days, 'version', version)
              from public.insurance_settings where organization_id = organization),
    'covers', coalesce((
      select jsonb_agg(jsonb_build_object('id', option_row.id, 'code', option_row.code, 'name', option_row.name,
        'kind', option_row.kind, 'mandatory', option_row.mandatory, 'description', option_row.description,
        'sort_order', option_row.sort_order, 'active', option_row.active, 'version', option_row.version)
        order by option_row.kind desc, option_row.sort_order, option_row.name)
      from public.insurance_cover_options option_row where option_row.organization_id = organization), '[]'::jsonb),
    'document_types', coalesce((
      select jsonb_agg(jsonb_build_object('id', type_row.id, 'doc_group', type_row.doc_group,
        'name', type_row.name, 'required', type_row.required, 'sort_order', type_row.sort_order,
        'active', type_row.active, 'version', type_row.version)
        order by type_row.doc_group, type_row.sort_order, type_row.name)
      from public.insurance_document_types type_row where type_row.organization_id = organization), '[]'::jsonb));
end;
$$;
revoke all on function public.get_insurance_settings() from public, anon;
grant execute on function public.get_insurance_settings() to authenticated;

-- ------------------------------------------------------------------ dashboard
create or replace function public.get_insurance_dashboard(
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
  organization uuid := app_private.insurance_actor_org('insurance.view');
  lead boolean := app_private.is_insurance_lead(organization);
  branch_ids uuid[] := app_private.insurance_branch_ids(organization);
  from_date date;
  to_date date;
  period_from timestamptz;
  period_to timestamptz;
  result jsonb;
begin
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  if target_branch_id is not null then
    if not target_branch_id = any(branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    branch_ids := array[target_branch_id];
  end if;
  from_date := coalesce(target_from_date, date_trunc('month', now() at time zone target_timezone)::date);
  to_date := coalesce(target_to_date, (now() at time zone target_timezone)::date);
  if from_date > to_date or to_date - from_date > 400 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_PERIOD';
  end if;
  period_from := from_date::timestamp at time zone target_timezone;
  period_to := (to_date + 1)::timestamp at time zone target_timezone;

  with cases as materialized (
    select case_row.*, booking_row.booking_number, booking_row.expected_delivery_date,
      customer_row.full_name as customer_name,
      (select count(*) filter (where d.status = 'REJECTED') from public.insurance_case_documents d
        where d.insurance_case_id = case_row.id and d.superseded_at is null)::int as docs_rejected,
      coalesce((select bool_and(q.valid_until is not null and q.valid_until < current_date)
                from public.insurance_quotes q where q.insurance_case_id = case_row.id and q.status = 'ACTIVE'), false) as quotes_expired,
      exists (select 1 from public.insurance_quotes q where q.insurance_case_id = case_row.id) as quoted
    from public.insurance_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    join public.customers customer_row on customer_row.id = case_row.customer_id
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(branch_ids)
  ), live_cases as materialized (
    -- Open cases, plus issued ones whose loan bank still has to go on the policy.
    select cases.*, app_private.insurance_case_attention(
      (select c from public.insurance_cases c where c.id = cases.id), cases.expected_delivery_date,
      cases.docs_rejected, cases.quotes_expired,
      app_private.insurance_hypothecation_pending((select c from public.insurance_cases c where c.id = cases.id))) as attention
    from cases
    where cases.status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')
       or (cases.status in ('POLICY_ISSUED', 'OWN_POLICY') and not cases.hypothecation_on_policy
           and cases.issued_at >= now() - interval '120 days')
  ), open_cases as materialized (
    select * from live_cases where status not in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')
  ), period_cases as materialized (
    select * from cases where created_at >= period_from and created_at < period_to
  ), issued as materialized (
    select * from cases where status = 'POLICY_ISSUED'
      and coalesce(issued_at, updated_at) >= period_from and coalesce(issued_at, updated_at) < period_to
  ), insured as materialized (
    select * from cases where status in ('POLICY_ISSUED', 'OWN_POLICY')
      and coalesce(issued_at, updated_at) >= period_from and coalesce(issued_at, updated_at) < period_to
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', from_date, 'to', to_date),
    'is_lead', lead,
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name)
                          from public.branches where id = any(app_private.insurance_branch_ids(organization))), '[]'::jsonb),
    'kpis', jsonb_build_object(
      'open', (select count(*) from open_cases),
      'mine_open', (select count(*) from open_cases where assigned_user_id = auth.uid()),
      'unassigned', (select count(*) from open_cases where assigned_user_id is null),
      'quotes_to_send', (select count(*) from open_cases where status = 'QUOTE_PENDING'),
      'waiting_customer', (select count(*) from open_cases where status = 'QUOTE_SHARED'),
      'proposal', (select count(*) from open_cases where status in ('CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED')),
      'due_before_delivery', (select count(*) from open_cases where expected_delivery_date is not null
                                and expected_delivery_date <= current_date + 7),
      'needs_action', (select count(*) from live_cases where attention is not null),
      'issued_count', (select count(*) from issued),
      'issued_premium', (select coalesce(sum(coalesce(total_premium, quoted_premium)), 0) from issued),
      'own_policy_count', (select count(*) from insured where status = 'OWN_POLICY'),
      'dealer_insured_percent', (select case when count(*) > 0
                                   then round(count(*) filter (where status = 'POLICY_ISSUED') * 100.0 / count(*), 1) end from insured),
      'renewals_due', (select count(*) from cases where status in ('POLICY_ISSUED', 'OWN_POLICY')
                        and od_end between current_date and current_date + 30
                        and not exists (select 1 from public.insurance_renewals r
                                        where r.insurance_case_id = cases.id and r.due_date = cases.od_end
                                          and r.status in ('RENEWED', 'LOST'))),
      'avg_days_to_issue', (select round(avg(extract(epoch from coalesce(issued_at, updated_at) - created_at) / 86400)::numeric, 1) from issued)),
    'attention', coalesce((
      select jsonb_agg(item order by item ->> 'sort')
      from (
        select jsonb_build_object('id', live_cases.id, 'case_number', 'INS-' || live_cases.booking_number,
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
      jsonb_build_object('stage', 'Quoted', 'value', (select count(*) from period_cases where quoted or status in ('CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED', 'POLICY_ISSUED'))),
      jsonb_build_object('stage', 'Accepted', 'value', (select count(*) from period_cases where status in ('CUSTOMER_ACCEPTED', 'PROPOSAL_SUBMITTED', 'POLICY_ISSUED'))),
      jsonb_build_object('stage', 'Proposal', 'value', (select count(*) from period_cases where status in ('PROPOSAL_SUBMITTED', 'POLICY_ISSUED'))),
      jsonb_build_object('stage', 'Policy issued', 'value', (select count(*) from period_cases where status = 'POLICY_ISSUED'))),
    'status_counts', (select coalesce(jsonb_object_agg(status, total), '{}'::jsonb)
                      from (select status, count(*) as total from cases group by status) counts),
    'insurers', coalesce((
      select jsonb_agg(jsonb_build_object('insurer', insurer_name, 'policies', policies, 'premium', premium)
                       order by policies desc)
      from (select coalesce(insurer, 'Not set') as insurer_name, count(*) as policies,
              coalesce(sum(coalesce(total_premium, quoted_premium)), 0) as premium
            from issued group by 1 order by count(*) desc limit 10) insurer_counts), '[]'::jsonb),
    'addons', coalesce((
      select jsonb_agg(jsonb_build_object('code', option_row.code, 'name', option_row.name,
        'policies', (select count(*) from issued where option_row.code = any(issued.covers))) order by option_row.sort_order)
      from public.insurance_cover_options option_row
      where option_row.organization_id = organization and option_row.kind = 'ADDON' and option_row.active), '[]'::jsonb),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', day, 'opened', opened, 'issued', issued_count,
        'premium', premium) order by day)
      from (
        select days.day::date as day,
          (select count(*) from period_cases where (created_at at time zone target_timezone)::date = days.day::date) as opened,
          (select count(*) from issued where (coalesce(issued_at, updated_at) at time zone target_timezone)::date = days.day::date) as issued_count,
          (select coalesce(sum(coalesce(total_premium, quoted_premium)), 0) from issued
            where (coalesce(issued_at, updated_at) at time zone target_timezone)::date = days.day::date) as premium
        from generate_series(from_date, to_date, interval '1 day') as days(day)) daily_rows), '[]'::jsonb),
    'team', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('user_id', person, 'name', (select full_name from public.profiles where id = person),
        'open', (select count(*) from open_cases where assigned_user_id = person),
        'needs_action', (select count(*) from live_cases where assigned_user_id = person and attention is not null),
        'issued', (select count(*) from issued where assigned_user_id = person),
        'premium', (select coalesce(sum(coalesce(total_premium, quoted_premium)), 0) from issued where assigned_user_id = person))
        order by (select full_name from public.profiles where id = person))
      from (select distinct person from public.branches branch_row,
              lateral app_private.insurance_desk_users(organization, branch_row.id) person
            where branch_row.id = any(branch_ids)) people), '[]'::jsonb) end,
    'payout', case when lead then (
      select jsonb_build_object('expected', coalesce(sum(payout_row.payout_expected), 0),
        'received', coalesce(sum(payout_row.payout_received), 0),
        'pending_cases', count(*) filter (where coalesce(payout_row.payout_received, 0) < coalesce(payout_row.payout_expected, 0)))
      from issued join public.insurance_case_payouts payout_row on payout_row.insurance_case_id = issued.id) end
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_insurance_dashboard(date, date, uuid, text) from public, anon;
grant execute on function public.get_insurance_dashboard(date, date, uuid, text) to authenticated;

-- ------------------------------------------------------------------ renewals
-- Writes a renewal row for every insured car whose own-damage cover ends within the window
-- (or ended in the last 30 days without a decision). Called by the renewals page.
create or replace function app_private.ensure_insurance_renewals(target_organization_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  window_days integer;
begin
  select renewal_window_days into window_days from public.insurance_settings
  where organization_id = target_organization_id;
  insert into public.insurance_renewals (organization_id, insurance_case_id, due_date)
  select case_row.organization_id, case_row.id, case_row.od_end
  from public.insurance_cases case_row
  where case_row.organization_id = target_organization_id and case_row.deleted_at is null
    and case_row.status in ('POLICY_ISSUED', 'OWN_POLICY') and case_row.od_end is not null
    and case_row.od_end between current_date - 30 and current_date + coalesce(window_days, 60)
  on conflict (insurance_case_id, due_date) do nothing;
end;
$$;
revoke all on function app_private.ensure_insurance_renewals(uuid) from public, anon, authenticated;

create or replace function public.get_insurance_renewals_page(
  target_view text default 'DUE_30',
  target_branch_id uuid default null,
  target_search text default null,
  page_number integer default 1,
  page_size integer default 25
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.insurance_actor_org('insurance.view');
  branch_ids uuid[] := app_private.insurance_branch_ids(organization);
  lead boolean := app_private.is_insurance_lead(organization);
  can_manage boolean := app_private.has_permission(organization, 'insurance.manage');
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  result jsonb;
begin
  if target_view not in ('DUE_30', 'DUE_60', 'OVERDUE', 'RENEWED', 'LOST', 'ALL')
     or page_number < 1 or page_size not in (25, 50, 100)
     or char_length(coalesce(search_value, '')) > 160 then
    raise exception using errcode = '22023', message = 'INVALID_INSURANCE_QUERY';
  end if;
  if target_branch_id is not null then
    if not target_branch_id = any(branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    branch_ids := array[target_branch_id];
  end if;
  perform app_private.ensure_insurance_defaults(organization);
  perform app_private.ensure_insurance_renewals(organization);

  with scoped as materialized (
    select renewal_row.*, case_row.branch_id, case_row.customer_id, case_row.assigned_user_id,
      case_row.insurer as current_insurer, case_row.policy_number, case_row.booking_id,
      coalesce(case_row.total_premium, case_row.quoted_premium) as last_premium, case_row.idv,
      booking_row.booking_number, booking_row.variant_id,
      customer_row.full_name as customer_name, customer_row.primary_phone as customer_phone,
      renewal_row.status in ('DUE', 'CONTACTED', 'QUOTED') as open_renewal
    from public.insurance_renewals renewal_row
    join public.insurance_cases case_row on case_row.id = renewal_row.insurance_case_id
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    join public.customers customer_row on customer_row.id = case_row.customer_id
    where renewal_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(branch_ids)
  ), filtered as materialized (
    select * from scoped
    where search_value is null
       or scoped.customer_name ilike '%' || search_value || '%'
       or scoped.booking_number ilike '%' || search_value || '%'
       or coalesce(scoped.policy_number, '') ilike '%' || search_value || '%'
       or (char_length(regexp_replace(search_value, '\D', '', 'g')) >= 4
           and scoped.customer_phone ilike '%' || regexp_replace(search_value, '\D', '', 'g') || '%')
  ), viewed as materialized (
    select * from filtered
    where case target_view
      when 'DUE_30' then open_renewal and due_date between current_date and current_date + 30
      when 'DUE_60' then open_renewal and due_date between current_date + 31 and current_date + 60
      when 'OVERDUE' then open_renewal and due_date < current_date
      when 'RENEWED' then status = 'RENEWED'
      when 'LOST' then status = 'LOST'
      else true end
  ), paged as (
    select * from viewed
    order by case when target_view in ('RENEWED', 'LOST') then coalesce(renewed_at, updated_at) end desc,
      due_date, id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'is_lead', lead, 'can_manage', can_manage, 'viewer_id', auth.uid(),
    'view_counts', jsonb_build_object(
      'DUE_30', (select count(*) from filtered where open_renewal and due_date between current_date and current_date + 30),
      'DUE_60', (select count(*) from filtered where open_renewal and due_date between current_date + 31 and current_date + 60),
      'OVERDUE', (select count(*) from filtered where open_renewal and due_date < current_date),
      'RENEWED', (select count(*) from filtered where status = 'RENEWED'),
      'LOST', (select count(*) from filtered where status = 'LOST'),
      'ALL', (select count(*) from filtered)),
    'kpis', jsonb_build_object(
      'due_30', (select count(*) from scoped where open_renewal and due_date between current_date and current_date + 30),
      'overdue', (select count(*) from scoped where open_renewal and due_date < current_date),
      'contacted', (select count(*) from scoped where status in ('CONTACTED', 'QUOTED')),
      'renewed', (select count(*) from scoped where status = 'RENEWED'),
      'renewal_rate', (select case when count(*) filter (where status in ('RENEWED', 'LOST')) > 0
                         then round(count(*) filter (where status = 'RENEWED') * 100.0
                                    / count(*) filter (where status in ('RENEWED', 'LOST')), 1) end from scoped),
      'renewed_premium', (select coalesce(sum(renewed_premium), 0) from scoped where status = 'RENEWED')),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name)
                          from public.branches where id = any(app_private.insurance_branch_ids(organization))), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'case_id', paged.insurance_case_id, 'status', paged.status, 'version', paged.version,
        'due_date', paged.due_date, 'days_left', paged.due_date - current_date,
        'case_number', 'INS-' || paged.booking_number, 'booking_number', paged.booking_number,
        'branch_name', (select name from public.branches where id = paged.branch_id),
        'customer_id', paged.customer_id, 'customer_name', paged.customer_name, 'customer_phone', paged.customer_phone,
        'vehicle', (select model_row.name || ' ' || variant_row.name from public.vehicle_variants variant_row
                    join public.vehicle_models model_row on model_row.id = variant_row.model_id
                    where variant_row.id = paged.variant_id),
        'current_insurer', paged.current_insurer, 'policy_number', paged.policy_number,
        'last_premium', paged.last_premium, 'idv', paged.idv,
        'assigned_user_id', paged.assigned_user_id,
        'assigned_user_name', (select full_name from public.profiles where id = paged.assigned_user_id),
        'can_work', can_manage and (lead or paged.assigned_user_id = auth.uid() or paged.assigned_user_id is null),
        'contacted_at', paged.contacted_at, 'quoted_insurer', paged.quoted_insurer,
        'quoted_premium', paged.quoted_premium, 'renewed_insurer', paged.renewed_insurer,
        'renewed_policy_number', paged.renewed_policy_number, 'renewed_premium', paged.renewed_premium,
        'renewed_od_end', paged.renewed_od_end, 'renewed_at', paged.renewed_at,
        'lost_reason', paged.lost_reason, 'next_followup_at', paged.next_followup_at,
        'followup_note', paged.followup_note, 'updated_at', paged.updated_at) order by paged.rn)
      from (select paged.*, row_number() over () as rn from paged) paged), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_insurance_renewals_page(text, uuid, text, integer, integer) from public, anon;
grant execute on function public.get_insurance_renewals_page(text, uuid, text, integer, integer) to authenticated;
