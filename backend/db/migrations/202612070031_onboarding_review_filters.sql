-- Onboarding Reviews: add Submitted date range (IST), Package completeness filter (ALL /
-- COMPLETE / MISSING), owner name/email search, and make KPI/tab counts follow active search,
-- completeness, and submitted-date filters so tabs always match the rows they open.

drop function if exists public.get_platform_onboarding_review_page(text, text, text, integer, integer);

create or replace function public.get_platform_onboarding_review_page(
  target_search text default null,
  target_status text default 'SUBMITTED',
  target_sort text default 'submitted_desc',
  target_page integer default 1,
  target_page_size integer default 25,
  target_submitted_from date default null,
  target_submitted_to date default null,
  target_completeness text default 'ALL'
)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare page_size integer := case when target_page_size in (25, 50, 100) then target_page_size else 25 end;
declare page_number integer := greatest(coalesce(target_page, 1), 1);
declare search_text text := nullif(btrim(coalesce(target_search, '')), '');
declare status_filter text := nullif(upper(btrim(coalesce(target_status, ''))), '');
declare sort_key text := coalesce(target_sort, 'submitted_desc');
declare completeness_filter text := upper(coalesce(nullif(btrim(target_completeness), ''), 'ALL'));
declare result jsonb;
begin
  perform app_private.require_platform_admin();
  if status_filter = 'ALL' then status_filter := null; end if;
  if sort_key not in ('submitted_desc', 'submitted_asc', 'dealership_asc', 'dealership_desc') then
    raise exception using errcode = '22023', message = 'INVALID_SORT';
  end if;
  if completeness_filter not in ('ALL', 'COMPLETE', 'MISSING') then
    raise exception using errcode = '22023', message = 'INVALID_COMPLETENESS';
  end if;

  with base as (
    select
      submission_row.*,
      app_private.onboarding_missing_items(
        submission_row.dealer_information || jsonb_build_object(
          'organization_name', submission_row.organization_name,
          'legal_name', submission_row.legal_name,
          'gst_number', submission_row.gst_number
        ),
        coalesce(
          (
            select jsonb_object_agg(document_row.document_type, document_row.object_file_id)
            from public.organization_onboarding_documents document_row
            where document_row.submission_id = submission_row.id
          ),
          '{}'::jsonb
        )
      ) as missing_items_arr
    from public.organization_onboarding_submissions submission_row
    where (target_submitted_from is null
        or submission_row.submitted_at >= timezone('Asia/Kolkata', target_submitted_from::timestamp))
      and (target_submitted_to is null
        or submission_row.submitted_at < timezone('Asia/Kolkata', (target_submitted_to + 1)::timestamp))
      and (
        search_text is null
        or submission_row.organization_name ilike '%' || search_text || '%'
        or submission_row.legal_name ilike '%' || search_text || '%'
        or submission_row.gst_number ilike '%' || search_text || '%'
        or exists (
          select 1
          from public.organizations organization_row
          join public.profiles owner_row on owner_row.id = organization_row.primary_owner_id
          where organization_row.id = submission_row.organization_id
            and (
              owner_row.full_name ilike '%' || search_text || '%'
              or owner_row.email ilike '%' || search_text || '%'
            )
        )
      )
  ),
  scoped as materialized (
    select *
    from base
    where completeness_filter = 'ALL'
      or (completeness_filter = 'COMPLETE' and coalesce(array_length(missing_items_arr, 1), 0) = 0)
      or (completeness_filter = 'MISSING' and coalesce(array_length(missing_items_arr, 1), 0) > 0)
  ),
  filtered as materialized (
    select *
    from scoped
    where status_filter is null or status = status_filter
  ),
  page_rows as (
    select *
    from filtered
    order by
      case when sort_key = 'submitted_desc' then submitted_at end desc,
      case when sort_key = 'submitted_asc' then submitted_at end asc,
      case when sort_key = 'dealership_asc' then organization_name end asc,
      case when sort_key = 'dealership_desc' then organization_name end desc,
      id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'kpis', (
      select jsonb_build_object(
        'submitted', count(*) filter (where status = 'SUBMITTED'),
        'changes_required', count(*) filter (where status = 'CHANGES_REQUIRED'),
        'approved', count(*) filter (where status = 'APPROVED'),
        'rejected', count(*) filter (where status = 'REJECTED'),
        'oldest_waiting_at', min(submitted_at) filter (where status = 'SUBMITTED')
      )
      from scoped
    ),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', page_rows.id,
        'organization_id', page_rows.organization_id,
        'version', page_rows.version,
        'organization_name', page_rows.organization_name,
        'legal_name', page_rows.legal_name,
        'gst_number', page_rows.gst_number,
        'status', page_rows.status,
        'submitted_at', page_rows.submitted_at,
        'reviewed_at', page_rows.reviewed_at,
        'review_note', page_rows.review_note,
        'owner', (
          select jsonb_build_object(
            'id', owner_row.id,
            'full_name', owner_row.full_name,
            'email', owner_row.email
          )
          from public.organizations organization_row
          join public.profiles owner_row on owner_row.id = organization_row.primary_owner_id
          where organization_row.id = page_rows.organization_id
        ),
        'reviewer', (select full_name from public.profiles where id = page_rows.reviewed_by),
        'document_count', (
          select count(*)
          from public.organization_onboarding_documents document_row
          where document_row.submission_id = page_rows.id
        ),
        'missing_items', to_jsonb(page_rows.missing_items_arr)
      ) order by
        case when sort_key = 'submitted_desc' then page_rows.submitted_at end desc,
        case when sort_key = 'submitted_asc' then page_rows.submitted_at end asc,
        case when sort_key = 'dealership_asc' then page_rows.organization_name end asc,
        case when sort_key = 'dealership_desc' then page_rows.organization_name end desc,
        page_rows.id)
      from page_rows
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$function$;

revoke all on function public.get_platform_onboarding_review_page(text, text, text, integer, integer, date, date, text) from public, anon;
grant execute on function public.get_platform_onboarding_review_page(text, text, text, integer, integer, date, date, text) to authenticated;

