-- Finance desk reads (owner plan 2026-12-14): the case list, one case, the dashboard, lenders,
-- the document checklist settings and the people a case can be given to.
--
-- Every read needs finance.view and returns only branches in the caller's scope (resolved once
-- per call). Payout figures are returned only to Finance Manager-level people.

-- Branches the caller may see, resolved once per call.
create or replace function app_private.finance_branch_ids(target_organization_id uuid)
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
revoke all on function app_private.finance_branch_ids(uuid) from public, anon, authenticated;

-- Why a case needs someone now, in words; null when it does not.
create or replace function app_private.finance_case_attention(
  case_row public.finance_cases, expected_delivery date, docs_rejected integer, docs_missing integer,
  query_lender text
)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when case_row.status in ('DISBURSED', 'REJECTED', 'CANCELLED') then null
    when query_lender is not null then 'Query from ' || query_lender
    when docs_rejected > 0 then docs_rejected || case when docs_rejected = 1 then ' document' else ' documents' end || ' rejected'
    when expected_delivery is not null and expected_delivery <= current_date + 7
         and case_row.status not in ('DO_RECEIVED') then
      case when expected_delivery < current_date then 'Delivery date passed, finance not cleared'
           else 'Delivery on ' || to_char(expected_delivery, 'DD Mon') || ', finance not cleared' end
    when case_row.next_followup_at is not null and case_row.next_followup_at < now() then 'Follow-up overdue'
    when case_row.assigned_user_id is null then 'Not taken yet'
    when case_row.due_at is not null and case_row.due_at < now() then 'Overdue'
    when case_row.status = 'DOCUMENTS_PENDING' and docs_missing > 0
         and coalesce(case_row.last_activity_at, case_row.updated_at) < now() - interval '3 days'
      then 'No movement for 3 days'
    else null
  end;
$$;
revoke all on function app_private.finance_case_attention(public.finance_cases, date, integer, integer, text) from public, anon, authenticated;

-- ------------------------------------------------------------------ case list
create or replace function public.get_finance_case_page(
  target_view text default 'ALL',
  target_branch_id uuid default null,
  target_lender_id uuid default null,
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
  organization uuid := app_private.finance_actor_org('finance.view');
  branch_ids uuid[];
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  month_start timestamptz;
  result jsonb;
begin
  if target_view not in ('MINE', 'UNASSIGNED', 'ATTENTION', 'DOCUMENTS', 'WITH_LENDER', 'APPROVED',
                         'DISBURSED', 'CLOSED', 'OPEN', 'ALL')
     or target_sort not in ('action:asc', 'updated:desc', 'created:desc', 'created:asc', 'delivery:asc', 'loan:desc')
     or page_number < 1 or page_size not in (25, 50, 100)
     or (target_from_date is not null and target_to_date is not null and target_from_date > target_to_date)
     or char_length(coalesce(search_value, '')) > 160 then
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_QUERY';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = target_timezone) then
    raise exception using errcode = '22023', message = 'INVALID_TIMEZONE';
  end if;
  branch_ids := app_private.finance_branch_ids(organization);
  if target_branch_id is not null then
    if not target_branch_id = any(branch_ids) then
      raise exception using errcode = '42501', message = 'BRANCH_ACCESS_REQUIRED';
    end if;
    branch_ids := array[target_branch_id];
  end if;
  month_start := date_trunc('month', now() at time zone target_timezone) at time zone target_timezone;

  with scoped as materialized (
    select case_row.*, booking_row.booking_number, booking_row.expected_delivery_date,
      booking_row.total_value as booking_value, booking_row.lead_id, booking_row.status as booking_status,
      booking_row.assigned_user_id as consultant_id, booking_row.variant_id,
      customer_row.full_name as customer_name, customer_row.primary_phone as customer_phone,
      docs.total as docs_total, docs.done as docs_done, docs.missing as docs_missing,
      docs.rejected as docs_rejected,
      apps.lender_names, apps.query_lender, apps.lender_ids
    from public.finance_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    join public.customers customer_row on customer_row.id = case_row.customer_id
    left join lateral (
      select count(*) filter (where document_row.required)::int as total,
        count(*) filter (where document_row.required and document_row.status in ('RECEIVED', 'VERIFIED'))::int as done,
        count(*) filter (where document_row.required and document_row.status = 'MISSING')::int as missing,
        count(*) filter (where document_row.status = 'REJECTED')::int as rejected
      from public.finance_case_documents document_row
      where document_row.finance_case_id = case_row.id and document_row.superseded_at is null
    ) docs on true
    left join lateral (
      select string_agg(distinct application_row.lender_name, ', ') filter (where application_row.status <> 'WITHDRAWN') as lender_names,
        min(application_row.lender_name) filter (where application_row.status = 'QUERY_RAISED') as query_lender,
        array_agg(application_row.lender_id) filter (where application_row.lender_id is not null) as lender_ids
      from public.finance_applications application_row
      where application_row.finance_case_id = case_row.id
    ) apps on true
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(branch_ids)
  ), annotated as materialized (
    select scoped.*,
      app_private.finance_case_attention(
        (select c from public.finance_cases c where c.id = scoped.id),
        scoped.expected_delivery_date, scoped.docs_rejected, scoped.docs_missing, scoped.query_lender) as attention
    from scoped
  ), filtered as materialized (
    select annotated.* from annotated
    where (target_lender_id is null or target_lender_id = any(coalesce(annotated.lender_ids, '{}')))
      and (target_assignee is null or annotated.assigned_user_id = target_assignee)
      and (target_from_date is null or (annotated.created_at at time zone target_timezone)::date >= target_from_date)
      and (target_to_date is null or (annotated.created_at at time zone target_timezone)::date <= target_to_date)
      and (search_value is null
           or annotated.booking_number ilike '%' || search_value || '%'
           or annotated.customer_name ilike '%' || search_value || '%'
           or annotated.customer_phone ilike '%' || regexp_replace(search_value, '\D', '', 'g') || '%'
              and char_length(regexp_replace(search_value, '\D', '', 'g')) >= 4
           or coalesce(annotated.application_reference, '') ilike '%' || search_value || '%'
           or coalesce(annotated.do_number, '') ilike '%' || search_value || '%')
  ), viewed as materialized (
    select filtered.* from filtered
    where case target_view
      when 'MINE' then filtered.assigned_user_id = auth.uid() and filtered.status not in ('DISBURSED', 'REJECTED', 'CANCELLED')
      when 'UNASSIGNED' then filtered.assigned_user_id is null and filtered.status not in ('DISBURSED', 'REJECTED', 'CANCELLED')
      when 'ATTENTION' then filtered.attention is not null
      when 'DOCUMENTS' then filtered.status = 'DOCUMENTS_PENDING'
      when 'WITH_LENDER' then filtered.status in ('APPLICATION_SUBMITTED', 'UNDER_REVIEW', 'QUERY_RAISED')
      when 'APPROVED' then filtered.status in ('APPROVED', 'DO_RECEIVED')
      when 'DISBURSED' then filtered.status = 'DISBURSED'
      when 'CLOSED' then filtered.status in ('REJECTED', 'CANCELLED')
      when 'OPEN' then filtered.status not in ('DISBURSED', 'REJECTED', 'CANCELLED')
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
      case when target_sort = 'loan:desc' then viewed.loan_amount end desc nulls last,
      viewed.created_at desc, viewed.id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from viewed),
    'view_counts', jsonb_build_object(
      'MINE', (select count(*) from filtered where assigned_user_id = auth.uid() and status not in ('DISBURSED', 'REJECTED', 'CANCELLED')),
      'UNASSIGNED', (select count(*) from filtered where assigned_user_id is null and status not in ('DISBURSED', 'REJECTED', 'CANCELLED')),
      'ATTENTION', (select count(*) from filtered where attention is not null),
      'DOCUMENTS', (select count(*) from filtered where status = 'DOCUMENTS_PENDING'),
      'WITH_LENDER', (select count(*) from filtered where status in ('APPLICATION_SUBMITTED', 'UNDER_REVIEW', 'QUERY_RAISED')),
      'APPROVED', (select count(*) from filtered where status in ('APPROVED', 'DO_RECEIVED')),
      'DISBURSED', (select count(*) from filtered where status = 'DISBURSED'),
      'CLOSED', (select count(*) from filtered where status in ('REJECTED', 'CANCELLED')),
      'OPEN', (select count(*) from filtered where status not in ('DISBURSED', 'REJECTED', 'CANCELLED')),
      'ALL', (select count(*) from filtered)),
    'kpis', jsonb_build_object(
      'open', (select count(*) from scoped where status not in ('DISBURSED', 'REJECTED', 'CANCELLED')),
      'documents_pending', (select count(*) from scoped where status = 'DOCUMENTS_PENDING'),
      'with_lender', (select count(*) from scoped where status in ('APPLICATION_SUBMITTED', 'UNDER_REVIEW', 'QUERY_RAISED')),
      'queries', (select count(*) from scoped where status = 'QUERY_RAISED' or query_lender is not null and status not in ('DISBURSED', 'REJECTED', 'CANCELLED')),
      'awaiting_disbursement', (select count(*) from scoped where status in ('APPROVED', 'DO_RECEIVED')),
      'disbursed_month', (select count(*) from scoped where status = 'DISBURSED' and coalesce(disbursed_at, updated_at) >= month_start),
      'disbursed_month_amount', (select coalesce(sum(coalesce(disbursed_amount, approved_amount, loan_amount)), 0)
                                 from scoped where status = 'DISBURSED' and coalesce(disbursed_at, updated_at) >= month_start)),
    'is_lead', app_private.is_finance_lead(organization),
    'can_manage', app_private.has_permission(organization, 'finance.manage'),
    'viewer_id', auth.uid(),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name) order by branch_row.name)
                          from public.branches branch_row
                          where branch_row.id = any(app_private.finance_branch_ids(organization))), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', paged.id, 'status', paged.status, 'version', paged.version, 'priority', paged.priority,
        'case_number', 'FIN-' || paged.booking_number,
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
        'applicant_type', paged.applicant_type,
        'on_road_price', coalesce(paged.on_road_price, paged.booking_value),
        'loan_amount', coalesce(paged.loan_amount, paged.approved_amount),
        'disbursed_amount', paged.disbursed_amount,
        'lender_names', paged.lender_names,
        'chosen_lender', (select lender_name from public.finance_applications where id = paged.chosen_application_id),
        'docs_total', coalesce(paged.docs_total, 0), 'docs_done', coalesce(paged.docs_done, 0),
        'docs_rejected', coalesce(paged.docs_rejected, 0),
        'assigned_user_id', paged.assigned_user_id,
        'assigned_user_name', (select full_name from public.profiles where id = paged.assigned_user_id),
        'due_at', paged.due_at, 'next_followup_at', paged.next_followup_at,
        'attention', paged.attention,
        'finance_cleared', paged.status in ('DO_RECEIVED', 'DISBURSED'),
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
revoke all on function public.get_finance_case_page(text, uuid, uuid, uuid, text, date, date, text, integer, integer, text) from public, anon;
grant execute on function public.get_finance_case_page(text, uuid, uuid, uuid, text, date, date, text, integer, integer, text) to authenticated;

-- ------------------------------------------------------------------ one case
create or replace function app_private.finance_case_json(target_case_id uuid, include_payout boolean)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', case_row.id, 'organization_id', case_row.organization_id, 'status', case_row.status,
    'version', case_row.version, 'priority', case_row.priority,
    'case_number', 'FIN-' || booking_row.booking_number,
    'branch_id', case_row.branch_id, 'branch_name', branch_row.name,
    'assigned_user_id', case_row.assigned_user_id, 'assigned_user_name', assignee_row.full_name,
    'claimed_at', case_row.claimed_at,
    'due_at', case_row.due_at, 'next_followup_at', case_row.next_followup_at,
    'followup_note', case_row.followup_note, 'notes', case_row.notes,
    'documents_requested_at', case_row.documents_requested_at,
    'created_at', case_row.created_at, 'updated_at', case_row.updated_at,
    'close_reason', case_row.close_reason, 'closed_at', case_row.closed_at,
    'finance_cleared', case_row.status in ('DO_RECEIVED', 'DISBURSED'),
    'booking', jsonb_build_object(
      'id', booking_row.id, 'booking_number', booking_row.booking_number, 'status', booking_row.status,
      'booking_amount', booking_row.booking_amount, 'total_value', booking_row.total_value,
      'expected_delivery_date', booking_row.expected_delivery_date, 'lead_id', booking_row.lead_id,
      'created_at', booking_row.created_at, 'color', booking_row.color,
      'consultant_id', booking_row.assigned_user_id, 'consultant_name', consultant_row.full_name,
      'vehicle', (select model_row.name || ' ' || variant_row.name from public.vehicle_variants variant_row
                  join public.vehicle_models model_row on model_row.id = variant_row.model_id
                  where variant_row.id = booking_row.variant_id),
      'payments', app_private.booking_payment_summary(booking_row)),
    'customer', jsonb_build_object(
      'id', customer_row.id, 'name', customer_row.full_name, 'phone', customer_row.primary_phone,
      'email', customer_row.primary_email),
    'loan', jsonb_build_object(
      'applicant_type', case_row.applicant_type, 'has_co_applicant', case_row.has_co_applicant,
      'co_applicant_name', case_row.co_applicant_name, 'co_applicant_relation', case_row.co_applicant_relation,
      'credit_score', case_row.credit_score, 'monthly_income', case_row.monthly_income,
      'existing_emi', case_row.existing_emi, 'employer_name', case_row.employer_name,
      'on_road_price', coalesce(case_row.on_road_price, booking_row.total_value),
      'loan_amount', case_row.loan_amount, 'down_payment', case_row.down_payment,
      'tenure_months', case_row.tenure_months, 'interest_rate', case_row.interest_rate,
      'emi', case_row.emi, 'processing_fee', case_row.processing_fee,
      'foir_percent', case when coalesce(case_row.monthly_income, 0) > 0
        then round((coalesce(case_row.existing_emi, 0) + coalesce(case_row.emi, 0)) * 100 / case_row.monthly_income, 1) end,
      'margin_money', case when coalesce(case_row.on_road_price, booking_row.total_value) is not null and case_row.loan_amount is not null
        then greatest(coalesce(case_row.on_road_price, booking_row.total_value) - case_row.loan_amount, 0) end),
    'chosen_application_id', case_row.chosen_application_id,
    'do', jsonb_build_object('number', case_row.do_number, 'amount', case_row.do_amount, 'date', case_row.do_date,
      'file_id', case_row.do_file_id, 'hypothecation_bank', case_row.hypothecation_bank),
    'disbursement', jsonb_build_object('amount', case_row.disbursed_amount, 'at', case_row.disbursed_at,
      'utr', case_row.disbursement_utr, 'payment_id', case_row.disbursement_payment_id),
    'payout', case when include_payout then (
      select jsonb_build_object('percent', payout_row.payout_percent, 'expected', payout_row.payout_expected,
        'received', payout_row.payout_received, 'received_at', payout_row.payout_received_at,
        'reference', payout_row.payout_reference)
      from (select 1) one left join public.finance_case_payouts payout_row on payout_row.finance_case_id = case_row.id) end,
    'documents', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', document_row.id, 'document_type', document_row.document_type,
        'applicant_role', document_row.applicant_role, 'required', document_row.required,
        'status', document_row.status, 'version', document_row.version,
        'object_file_id', document_row.object_file_id, 'file_name', file_row.original_file_name,
        'mime_type', file_row.mime_type, 'seen_offline', document_row.seen_offline,
        'reject_reason', document_row.reject_reason,
        'uploaded_at', document_row.uploaded_at, 'uploaded_by_name', uploader_row.full_name,
        'verified_at', document_row.verified_at, 'verified_by_name', verifier_row.full_name)
        order by document_row.applicant_role, document_row.sort_order, document_row.document_type)
      from public.finance_case_documents document_row
      left join public.object_files file_row on file_row.id = document_row.object_file_id
      left join public.profiles uploader_row on uploader_row.id = document_row.uploaded_by
      left join public.profiles verifier_row on verifier_row.id = document_row.verified_by
      where document_row.finance_case_id = case_row.id and document_row.superseded_at is null
    ), '[]'::jsonb),
    'applications', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', application_row.id, 'lender_id', application_row.lender_id,
        'lender_name', application_row.lender_name, 'customer_own_bank', application_row.customer_own_bank,
        'scheme_id', application_row.scheme_id,
        'scheme_name', (select name from public.finance_lender_schemes where id = application_row.scheme_id),
        'application_number', application_row.application_number, 'status', application_row.status,
        'version', application_row.version,
        'requested_amount', application_row.requested_amount, 'sanctioned_amount', application_row.sanctioned_amount,
        'interest_rate', application_row.interest_rate, 'tenure_months', application_row.tenure_months,
        'emi', application_row.emi, 'processing_fee', application_row.processing_fee,
        'total_interest', case when application_row.emi is not null and application_row.tenure_months is not null
            and application_row.sanctioned_amount is not null
          then greatest(application_row.emi * application_row.tenure_months - application_row.sanctioned_amount, 0) end,
        'query_text', application_row.query_text, 'query_raised_at', application_row.query_raised_at,
        'query_resolved_at', application_row.query_resolved_at,
        'rejection_reason', application_row.rejection_reason,
        'submitted_at', application_row.submitted_at, 'decided_at', application_row.decided_at,
        'chosen', application_row.id = case_row.chosen_application_id)
        order by application_row.submitted_at, application_row.id)
      from public.finance_applications application_row
      where application_row.finance_case_id = case_row.id
    ), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object('id', event_row.id, 'event', event_row.event,
        'from_status', event_row.from_status, 'to_status', event_row.to_status, 'note', event_row.note,
        'metadata', case when include_payout then event_row.metadata else event_row.metadata - 'payout' end,
        'created_at', event_row.created_at, 'actor_name', actor_row.full_name)
        order by event_row.created_at desc, event_row.id)
      from public.finance_case_events event_row
      left join public.profiles actor_row on actor_row.id = event_row.actor_id
      where event_row.finance_case_id = case_row.id
        and (include_payout or event_row.event <> 'payout_recorded')
    ), '[]'::jsonb)
  )
  from public.finance_cases case_row
  join public.bookings booking_row on booking_row.id = case_row.booking_id
  join public.customers customer_row on customer_row.id = case_row.customer_id
  join public.branches branch_row on branch_row.id = case_row.branch_id
  left join public.profiles assignee_row on assignee_row.id = case_row.assigned_user_id
  left join public.profiles consultant_row on consultant_row.id = booking_row.assigned_user_id
  where case_row.id = target_case_id;
$$;
revoke all on function app_private.finance_case_json(uuid, boolean) from public, anon, authenticated;

create or replace function public.get_finance_case_detail(target_case_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.view');
  case_row public.finance_cases%rowtype;
  lead boolean := app_private.is_finance_lead(organization);
  can_manage boolean := app_private.has_permission(organization, 'finance.manage');
begin
  select * into case_row from public.finance_cases
  where id = target_case_id and organization_id = organization and deleted_at is null;
  if not found or not app_private.can_access_branch(organization, case_row.branch_id) then
    raise exception using errcode = 'P0002', message = 'FINANCE_CASE_NOT_FOUND';
  end if;
  return app_private.finance_case_json(case_row.id, lead) || jsonb_build_object(
    'permissions', jsonb_build_object(
      'is_lead', lead,
      'can_work', can_manage and (lead or case_row.assigned_user_id = auth.uid()),
      'can_take', can_manage and case_row.assigned_user_id is null
                  and case_row.status not in ('DISBURSED', 'REJECTED', 'CANCELLED'),
      'can_upload', app_private.has_permission(organization, 'document.upload'),
      'can_download', app_private.has_permission(organization, 'document.download')));
end;
$$;
revoke all on function public.get_finance_case_detail(uuid) from public, anon;
grant execute on function public.get_finance_case_detail(uuid) to authenticated;

-- People a case can be given to: active Finance Managers and Executives covering its branch.
create or replace function public.get_finance_assignees(target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.view');
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', profile_row.id, 'name', profile_row.full_name,
      'role', (select role_row.name from public.user_role_assignments assignment_row
               join public.roles role_row on role_row.id = assignment_row.role_id
               where assignment_row.user_id = profile_row.id and assignment_row.active limit 1),
      'open_cases', (select count(*) from public.finance_cases case_row
                     where case_row.organization_id = organization and case_row.assigned_user_id = profile_row.id
                       and case_row.deleted_at is null
                       and case_row.status not in ('DISBURSED', 'REJECTED', 'CANCELLED')))
      order by profile_row.full_name)
    from public.profiles profile_row
    where profile_row.id in (
      select person from public.branches branch_row,
        lateral app_private.finance_desk_users(organization, branch_row.id) person
      where branch_row.organization_id = organization
        and (target_branch_id is null or branch_row.id = target_branch_id)
        and branch_row.id = any(app_private.finance_branch_ids(organization)))
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_finance_assignees(uuid) from public, anon;
grant execute on function public.get_finance_assignees(uuid) to authenticated;

-- ------------------------------------------------------------------ lenders
create or replace function public.get_finance_lenders(include_inactive boolean default false)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.view');
  lead boolean := app_private.is_finance_lead(organization);
  scope_branch_ids uuid[] := app_private.finance_branch_ids(organization);
begin
  return jsonb_build_object(
    'is_lead', lead,
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name)
                          from public.branches where id = any(scope_branch_ids)), '[]'::jsonb),
    'models', coalesce((select jsonb_agg(jsonb_build_object('id', model_row.id, 'name', model_row.name) order by model_row.name)
                        from public.vehicle_models model_row
                        where model_row.organization_id = organization and model_row.active), '[]'::jsonb),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', lender_row.id, 'name', lender_row.name, 'lender_type', lender_row.lender_type,
        'branch_ids', lender_row.branch_ids,
        'branch_names', (select string_agg(name, ', ' order by name) from public.branches
                         where id = any(coalesce(lender_row.branch_ids, '{}'))),
        'contact_name', lender_row.contact_name, 'contact_phone', lender_row.contact_phone,
        'contact_email', lender_row.contact_email, 'notes', lender_row.notes,
        'active', lender_row.active, 'version', lender_row.version,
        'payout_percent', case when lead then (select payout_percent from public.finance_lender_payouts
                                               where lender_id = lender_row.id) end,
        'applications', stats.applications, 'approved', stats.approved, 'rejected', stats.rejected,
        'approval_rate', case when stats.approved + stats.rejected > 0
                              then round(stats.approved * 100.0 / (stats.approved + stats.rejected), 1) end,
        'avg_days_to_decide', stats.avg_days,
        'schemes', coalesce((
          select jsonb_agg(jsonb_build_object('id', scheme_row.id, 'name', scheme_row.name,
            'interest_rate', scheme_row.interest_rate, 'max_tenure_months', scheme_row.max_tenure_months,
            'valid_until', scheme_row.valid_until, 'model_ids', scheme_row.model_ids,
            'notes', scheme_row.notes, 'active', scheme_row.active, 'version', scheme_row.version,
            'expired', scheme_row.valid_until is not null and scheme_row.valid_until < current_date)
            order by scheme_row.name)
          from public.finance_lender_schemes scheme_row
          where scheme_row.lender_id = lender_row.id and (include_inactive or scheme_row.active)), '[]'::jsonb))
        order by lender_row.active desc, lender_row.name)
      from public.finance_lenders lender_row
      left join lateral (
        select count(*)::int as applications,
          count(*) filter (where application_row.status = 'APPROVED')::int as approved,
          count(*) filter (where application_row.status = 'REJECTED')::int as rejected,
          round(avg(extract(epoch from application_row.decided_at - application_row.submitted_at) / 86400)
                filter (where application_row.decided_at is not null)::numeric, 1) as avg_days
        from public.finance_applications application_row
        join public.finance_cases case_row on case_row.id = application_row.finance_case_id
        where application_row.lender_id = lender_row.id and case_row.branch_id = any(scope_branch_ids)
      ) stats on true
      where lender_row.organization_id = organization and lender_row.deleted_at is null
        and (include_inactive or lender_row.active)
        and (lender_row.branch_ids is null or lender_row.branch_ids && scope_branch_ids)
    ), '[]'::jsonb));
end;
$$;
revoke all on function public.get_finance_lenders(boolean) from public, anon;
grant execute on function public.get_finance_lenders(boolean) to authenticated;

create or replace function public.get_finance_document_types()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.finance_actor_org('finance.view');
begin
  perform app_private.ensure_finance_document_types(organization);
  return jsonb_build_object(
    'is_lead', app_private.is_finance_lead(organization),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('id', type_row.id, 'applicant_type', type_row.applicant_type,
        'name', type_row.name, 'required', type_row.required, 'sort_order', type_row.sort_order,
        'active', type_row.active, 'version', type_row.version)
        order by type_row.applicant_type, type_row.sort_order, type_row.name)
      from public.finance_document_types type_row where type_row.organization_id = organization), '[]'::jsonb));
end;
$$;
revoke all on function public.get_finance_document_types() from public, anon;
grant execute on function public.get_finance_document_types() to authenticated;

-- ------------------------------------------------------------------ dashboard
create or replace function public.get_finance_dashboard(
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
  organization uuid := app_private.finance_actor_org('finance.view');
  lead boolean := app_private.is_finance_lead(organization);
  branch_ids uuid[] := app_private.finance_branch_ids(organization);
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
    raise exception using errcode = '22023', message = 'INVALID_FINANCE_PERIOD';
  end if;
  period_from := from_date::timestamp at time zone target_timezone;
  period_to := (to_date + 1)::timestamp at time zone target_timezone;

  with cases as materialized (
    select case_row.*, booking_row.booking_number, booking_row.expected_delivery_date,
      customer_row.full_name as customer_name,
      (select count(*) filter (where d.status = 'REJECTED') from public.finance_case_documents d
        where d.finance_case_id = case_row.id and d.superseded_at is null)::int as docs_rejected,
      (select count(*) filter (where d.required and d.status = 'MISSING') from public.finance_case_documents d
        where d.finance_case_id = case_row.id and d.superseded_at is null)::int as docs_missing,
      (select min(a.lender_name) from public.finance_applications a
        where a.finance_case_id = case_row.id and a.status = 'QUERY_RAISED') as query_lender
    from public.finance_cases case_row
    join public.bookings booking_row on booking_row.id = case_row.booking_id
    join public.customers customer_row on customer_row.id = case_row.customer_id
    where case_row.organization_id = organization and case_row.deleted_at is null
      and case_row.branch_id = any(branch_ids)
  ), open_cases as materialized (
    select cases.*, app_private.finance_case_attention(
      (select c from public.finance_cases c where c.id = cases.id), cases.expected_delivery_date,
      cases.docs_rejected, cases.docs_missing, cases.query_lender) as attention
    from cases where cases.status not in ('DISBURSED', 'REJECTED', 'CANCELLED')
  ), period_cases as materialized (
    select * from cases where created_at >= period_from and created_at < period_to
  ), period_bookings as materialized (
    select booking_row.* from public.bookings booking_row
    where booking_row.organization_id = organization and booking_row.deleted_at is null
      and booking_row.branch_id = any(branch_ids)
      and booking_row.created_at >= period_from and booking_row.created_at < period_to
      and booking_row.status <> 'CANCELLED'
  ), period_apps as materialized (
    select application_row.* from public.finance_applications application_row
    join cases on cases.id = application_row.finance_case_id
    where application_row.submitted_at >= period_from and application_row.submitted_at < period_to
  ), disbursed as materialized (
    select * from cases where status = 'DISBURSED'
      and coalesce(disbursed_at, updated_at) >= period_from and coalesce(disbursed_at, updated_at) < period_to
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', from_date, 'to', to_date),
    'is_lead', lead,
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name)
                          from public.branches where id = any(app_private.finance_branch_ids(organization))), '[]'::jsonb),
    'kpis', jsonb_build_object(
      'open', (select count(*) from open_cases),
      'mine_open', (select count(*) from open_cases where assigned_user_id = auth.uid()),
      'unassigned', (select count(*) from open_cases where assigned_user_id is null),
      'documents_pending', (select count(*) from open_cases where status = 'DOCUMENTS_PENDING'),
      'with_lender', (select count(*) from open_cases where status in ('APPLICATION_SUBMITTED', 'UNDER_REVIEW', 'QUERY_RAISED')),
      'queries', (select count(*) from open_cases where query_lender is not null or status = 'QUERY_RAISED'),
      'awaiting_disbursement', (select count(*) from open_cases where status in ('APPROVED', 'DO_RECEIVED')),
      'do_received', (select count(*) from open_cases where status = 'DO_RECEIVED'),
      'needs_action', (select count(*) from open_cases where attention is not null),
      'disbursed_count', (select count(*) from disbursed),
      'disbursed_amount', (select coalesce(sum(coalesce(disbursed_amount, approved_amount, loan_amount)), 0) from disbursed),
      'bookings', (select count(*) from period_bookings),
      'bookings_with_finance', (select count(*) from period_bookings where finance_required),
      'penetration_percent', (select case when count(*) > 0 then round(count(*) filter (where finance_required) * 100.0 / count(*), 1) end from period_bookings),
      'approval_rate', (select case when count(*) filter (where status in ('APPROVED', 'REJECTED')) > 0
          then round(count(*) filter (where status = 'APPROVED') * 100.0 / count(*) filter (where status in ('APPROVED', 'REJECTED')), 1) end
        from period_apps),
      'avg_days_to_disburse', (select round(avg(extract(epoch from coalesce(disbursed_at, updated_at) - created_at) / 86400)::numeric, 1) from disbursed)),
    'attention', coalesce((
      select jsonb_agg(item order by item ->> 'sort')
      from (
        select jsonb_build_object('id', open_cases.id, 'case_number', 'FIN-' || open_cases.booking_number,
          'customer_name', open_cases.customer_name, 'status', open_cases.status,
          'reason', open_cases.attention, 'assigned_user_name', (select full_name from public.profiles where id = open_cases.assigned_user_id),
          'expected_delivery_date', open_cases.expected_delivery_date,
          'sort', coalesce(to_char(open_cases.expected_delivery_date, 'YYYYMMDD'), '99999999') || open_cases.id) as item
        from open_cases
        where open_cases.attention is not null
          and (lead or open_cases.assigned_user_id = auth.uid() or open_cases.assigned_user_id is null)
        order by open_cases.expected_delivery_date nulls last, open_cases.created_at
        limit 8) attention_rows), '[]'::jsonb),
    'funnel', jsonb_build_array(
      jsonb_build_object('stage', 'Finance required', 'value', (select count(*) from period_cases)),
      jsonb_build_object('stage', 'Documents complete', 'value', (select count(*) from period_cases where status not in ('DOCUMENTS_PENDING', 'CANCELLED') or docs_missing = 0)),
      jsonb_build_object('stage', 'Sent to lender', 'value', (select count(*) from period_cases where exists (select 1 from public.finance_applications a where a.finance_case_id = period_cases.id))),
      jsonb_build_object('stage', 'Approved', 'value', (select count(*) from period_cases where status in ('APPROVED', 'DO_RECEIVED', 'DISBURSED'))),
      jsonb_build_object('stage', 'DO received', 'value', (select count(*) from period_cases where status in ('DO_RECEIVED', 'DISBURSED'))),
      jsonb_build_object('stage', 'Disbursed', 'value', (select count(*) from period_cases where status = 'DISBURSED'))),
    'status_counts', (select coalesce(jsonb_object_agg(status, total), '{}'::jsonb)
                      from (select status, count(*) as total from cases group by status) counts),
    'lenders', coalesce((
      select jsonb_agg(jsonb_build_object('lender', lender_name, 'submitted', submitted, 'approved', approved,
        'rejected', rejected) order by submitted desc)
      from (select lender_name, count(*) as submitted,
              count(*) filter (where status = 'APPROVED') as approved,
              count(*) filter (where status = 'REJECTED') as rejected
            from period_apps group by lender_name order by count(*) desc limit 10) lender_counts), '[]'::jsonb),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', day, 'opened', opened, 'disbursed', disbursed_count,
        'amount', amount) order by day)
      from (
        select days.day::date as day,
          (select count(*) from period_cases where (created_at at time zone target_timezone)::date = days.day::date) as opened,
          (select count(*) from disbursed where (coalesce(disbursed_at, updated_at) at time zone target_timezone)::date = days.day::date) as disbursed_count,
          (select coalesce(sum(coalesce(disbursed_amount, approved_amount, loan_amount)), 0) from disbursed
            where (coalesce(disbursed_at, updated_at) at time zone target_timezone)::date = days.day::date) as amount
        from generate_series(from_date, to_date, interval '1 day') as days(day)) daily_rows), '[]'::jsonb),
    'team', case when lead then coalesce((
      select jsonb_agg(jsonb_build_object('user_id', person, 'name', (select full_name from public.profiles where id = person),
        'open', (select count(*) from open_cases where assigned_user_id = person),
        'needs_action', (select count(*) from open_cases where assigned_user_id = person and attention is not null),
        'queries', (select count(*) from open_cases where assigned_user_id = person and query_lender is not null),
        'disbursed', (select count(*) from disbursed where assigned_user_id = person)))
      from (select distinct person from public.branches branch_row,
              lateral app_private.finance_desk_users(organization, branch_row.id) person
            where branch_row.id = any(branch_ids)) people), '[]'::jsonb) end,
    'payout', case when lead then (
      select jsonb_build_object('expected', coalesce(sum(payout_row.payout_expected), 0),
        'received', coalesce(sum(payout_row.payout_received), 0),
        'pending_cases', count(*) filter (where coalesce(payout_row.payout_received, 0) < coalesce(payout_row.payout_expected, 0)))
      from disbursed join public.finance_case_payouts payout_row on payout_row.finance_case_id = disbursed.id) end
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_finance_dashboard(date, date, uuid, text) from public, anon;
grant execute on function public.get_finance_dashboard(date, date, uuid, text) to authenticated;
