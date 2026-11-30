-- Reviews per Telecaller and Sales Consultant for their managers (product decision
-- 2026-11-28): Sales Manager, GM Sales, Client Admin and Business Owner see how many review
-- links each of them sent, how many customers filled them, the stars and how many went on to
-- Google. Read only.
--
-- Scope: an organization-wide caller sees every Telecaller and Sales Consultant; a
-- branch-scoped caller (a Sales Manager on one showroom, a GM on selected branches) sees the
-- staff who work in those branches, and only the requests sent for those branches. A request
-- belongs to whoever sent it (`feedback_requests.requested_by`), as on their own Reviews page.
-- Only names and counts are returned: no customer name, phone or review text.

create or replace function public.get_staff_review_performance(
  target_from date,
  target_to date,
  target_role text default 'all',
  target_search text default '',
  target_page integer default 1,
  target_page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $$
declare
  access jsonb;
  org uuid;
  org_wide boolean;
  scope_ids uuid[];
  range_start timestamptz;
  range_end timestamptz;
  normalized_role text := lower(coalesce(target_role, 'all'));
  term text := left(btrim(coalesce(target_search, '')), 80);
  page_size integer := case when target_page_size in (25, 50, 100) then target_page_size else 25 end;
  page_offset integer := (greatest(coalesce(target_page, 1), 1) - 1)
    * case when target_page_size in (25, 50, 100) then target_page_size else 25 end;
begin
  access := public.get_access_context();
  org := app_private.current_tenant_organization();
  if org is null
    or access ->> 'destination' is distinct from 'CRM'
    or (access ->> 'organization_id')::uuid is distinct from org
    or access ->> 'role_key' not in ('business-owner', 'gm-sales', 'showroom-manager', 'client-admin')
  then
    raise exception using errcode = '42501', message = 'STAFF_REVIEWS_PERMISSION_REQUIRED';
  end if;
  if target_from is null or target_to is null or target_to < target_from
    or target_to - target_from > 366
  then
    raise exception using errcode = '22023', message = 'INVALID_REVIEW_RANGE';
  end if;
  if normalized_role not in ('all', 'telecaller', 'sales-consultant') then
    raise exception using errcode = '22023', message = 'INVALID_STAFF_ROLE';
  end if;

  org_wide := access ->> 'role_key' in ('business-owner', 'client-admin')
    or app_private.has_organization_wide_scope(org);
  scope_ids := case when org_wide then null else app_private.actor_branch_scope(org) end;
  -- Days in India time, like every other report.
  range_start := target_from::timestamp at time zone 'Asia/Kolkata';
  range_end := (target_to + 1)::timestamp at time zone 'Asia/Kolkata';

  return (
    with staff as materialized (
      -- One row per person; a Sales Consultant with the Telecaller bundle counts once.
      select distinct on (assignment_row.user_id)
        assignment_row.user_id,
        role_row.role_key,
        profile_row.full_name
      from public.user_role_assignments assignment_row
      join public.roles role_row
        on role_row.id = assignment_row.role_id
       and role_row.organization_id = assignment_row.organization_id
      join public.profiles profile_row
        on profile_row.id = assignment_row.user_id
      where assignment_row.organization_id = org
        and assignment_row.active
        and role_row.role_key in ('telecaller', 'sales-consultant')
        and profile_row.deleted_at is null
        and (
          org_wide
          or app_private.user_working_branch_ids(org, assignment_row.user_id) && scope_ids
        )
      order by assignment_row.user_id,
        case role_row.role_key when 'sales-consultant' then 0 else 1 end
    ), requests as materialized (
      select feedback_row.requested_by,
        feedback_row.rating,
        feedback_row.review_redirected_at,
        feedback_row.completed_at,
        case
          when feedback_row.status = 'COMPLETED' then 'FILLED'
          when feedback_row.token_expires_at > now() then 'AWAITING'
          else 'EXPIRED'
        end as review_state
      from public.feedback_requests feedback_row
      join staff on staff.user_id = feedback_row.requested_by
      where feedback_row.organization_id = org
        and feedback_row.created_at >= range_start
        and feedback_row.created_at < range_end
        and (org_wide or feedback_row.branch_id = any(scope_ids))
    ), per_staff as materialized (
      select staff.user_id,
        staff.full_name,
        staff.role_key,
        count(request.requested_by) as sent,
        count(*) filter (where request.review_state = 'FILLED') as filled,
        count(*) filter (where request.review_state = 'AWAITING') as awaiting,
        round(avg(request.rating) filter (where request.review_state = 'FILLED'), 1)
          as average_rating,
        count(*) filter (where request.review_state = 'FILLED' and request.rating = 5)
          as five_star,
        count(*) filter (where request.review_state = 'FILLED' and request.rating <= 3)
          as low_rating,
        count(*) filter (where request.review_redirected_at is not null) as sent_to_google,
        max(request.completed_at) as last_review_at
      from staff
      left join requests request on request.requested_by = staff.user_id
      group by staff.user_id, staff.full_name, staff.role_key
    ), listed as (
      select *
      from per_staff
      where (normalized_role = 'all' or role_key = normalized_role)
        and (term = '' or full_name ilike '%' || replace(replace(term, '%', ''), '_', '') || '%')
    )
    select jsonb_build_object(
      'kpis', (
        select jsonb_build_object(
          'staff', count(*),
          'staff_asking', count(*) filter (where sent > 0),
          'sent', coalesce(sum(sent), 0),
          'filled', coalesce(sum(filled), 0),
          'average_rating', (
            select round(avg(r.rating), 1) from requests r
            join listed l on l.user_id = r.requested_by
            where r.review_state = 'FILLED'
          ),
          'five_star', coalesce(sum(five_star), 0),
          'low_rating', coalesce(sum(low_rating), 0),
          'sent_to_google', coalesce(sum(sent_to_google), 0)
        )
        from listed
      ),
      'total', (select count(*) from listed),
      'records', coalesce((
        select jsonb_agg(jsonb_build_object(
          'user_id', page_row.user_id,
          'name', coalesce(nullif(btrim(page_row.full_name), ''), 'Unnamed user'),
          'role', page_row.role_key,
          'sent', page_row.sent,
          'filled', page_row.filled,
          'awaiting', page_row.awaiting,
          'average_rating', page_row.average_rating,
          'five_star', page_row.five_star,
          'low_rating', page_row.low_rating,
          'sent_to_google', page_row.sent_to_google,
          'last_review_at', page_row.last_review_at
        ) order by page_row.filled desc, page_row.average_rating desc nulls last,
          page_row.sent desc, page_row.full_name, page_row.user_id)
        from (
          select * from listed
          order by filled desc, average_rating desc nulls last, sent desc, full_name, user_id
          limit page_size offset page_offset
        ) page_row
      ), '[]'::jsonb)
    )
  );
end;
$$;

revoke all on function public.get_staff_review_performance(date, date, text, text, integer, integer) from public;
grant execute on function public.get_staff_review_performance(date, date, text, text, integer, integer) to authenticated;
grant execute on function public.get_staff_review_performance(date, date, text, text, integer, integer) to service_role;
