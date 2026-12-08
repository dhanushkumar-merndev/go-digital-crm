-- Dealerships page (AGENTS.md §54.10 §10-11): how each dealership is doing, not only who it is.
--
-- get_platform_dealership_page (from 202612070001; this body starts from the live definition)
-- gains, per row:
--   health (RED / AMBER / GREEN / NONE) with the reasons behind it, active users in 7 days,
--   last sign-in, leads in 30 days and an 8-week trend, users and branches against the plan
--   limit, failing connections, and onboarding progress for dealerships not live yet.
-- New quick views (target_view): ATTENTION, QUIET, LOW_CREDITS, ONBOARDING, SUSPENDED.
-- New sorts: credits, users, health. activity_desc now orders before paging; it used to page
-- by created date and only reorder inside the page.
--
-- grant_platform_credits now refuses a reason without letters (REASON_REQUIRED), so a test
-- grant cannot be recorded with "435345345" as its reason.

drop function if exists public.get_platform_dealership_page(text, text, uuid, text, date, date, text, integer, integer);

create or replace function public.get_platform_dealership_page(
  target_search text default null,
  target_status text default null,
  target_plan_id uuid default null,
  target_state text default null,
  target_created_from date default null,
  target_created_to date default null,
  target_sort text default 'created_desc',
  target_page integer default 1,
  target_page_size integer default 25,
  target_view text default 'ALL'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare page_size integer := case when target_page_size in (25, 50, 100) then target_page_size else 25 end;
declare page_number integer := greatest(coalesce(target_page, 1), 1);
declare search_text text := nullif(btrim(coalesce(target_search, '')), '');
declare status_filter text := nullif(upper(btrim(coalesce(target_status, ''))), '');
declare sort_key text := coalesce(target_sort, 'created_desc');
declare view_key text := upper(coalesce(nullif(btrim(target_view), ''), 'ALL'));
declare low_threshold bigint := coalesce((
  select (value #>> '{}')::bigint from public.platform_settings where key = 'low_credit_threshold'), 500);
declare total_count bigint;
declare rows_data jsonb;
declare view_counts jsonb;
begin
  perform app_private.require_platform_admin();
  if status_filter = 'ALL' then status_filter := null; end if;
  if sort_key not in ('created_desc', 'created_asc', 'name_asc', 'name_desc', 'activity_desc',
                      'credits_desc', 'credits_asc', 'users_desc', 'health') then
    raise exception using errcode = '22023', message = 'INVALID_SORT';
  end if;
  if view_key not in ('ALL', 'ATTENTION', 'QUIET', 'LOW_CREDITS', 'ONBOARDING', 'SUSPENDED') then
    raise exception using errcode = '22023', message = 'INVALID_VIEW';
  end if;

  with base as materialized (
    select organization_row.*
    from public.organizations organization_row
    where (status_filter is null or organization_row.status::text = status_filter)
      -- Soft-deleted tenants appear only when asked for, so the list and the KPI agree.
      and (status_filter = 'SOFT_DELETED' or organization_row.deleted_at is null)
      and (target_plan_id is null or organization_row.plan_id = target_plan_id)
      and (target_state is null or organization_row.state ilike btrim(target_state))
      and (target_created_from is null
        or organization_row.created_at >= timezone('Asia/Kolkata', target_created_from::timestamp))
      and (target_created_to is null
        or organization_row.created_at < timezone('Asia/Kolkata', (target_created_to + 1)::timestamp))
      and (
        search_text is null
        or organization_row.name ilike '%' || search_text || '%'
        or organization_row.slug ilike '%' || search_text || '%'
        or organization_row.legal_name ilike '%' || search_text || '%'
        or organization_row.id::text = lower(search_text)
        or exists (
          select 1 from public.profiles owner_row
          where owner_row.id = organization_row.primary_owner_id
            and (owner_row.email ilike '%' || search_text || '%'
              or owner_row.phone ilike '%' || search_text || '%')
        )
      )
  ), signals as materialized (
    select base.*,
      coalesce((
        select balance_row.balance from public.credit_balances balance_row
        where balance_row.organization_id = base.id and balance_row.ledger_kind = 'AI'
      ), 0) as credit_balance,
      (select count(*) from public.profiles profile_row
        where profile_row.organization_id = base.id and profile_row.active and profile_row.deleted_at is null
      ) as user_count,
      (select count(*) from public.branches branch_row
        where branch_row.organization_id = base.id and branch_row.active and branch_row.deleted_at is null
      ) as branch_count,
      (select max(user_row.last_sign_in_at) from public.profiles profile_row
        join auth.users user_row on user_row.id = profile_row.id
        where profile_row.organization_id = base.id and profile_row.deleted_at is null
      ) as last_sign_in_at,
      (select count(*) from public.profiles profile_row
        join auth.users user_row on user_row.id = profile_row.id
        where profile_row.organization_id = base.id and profile_row.active and profile_row.deleted_at is null
          and user_row.last_sign_in_at > now() - interval '7 days'
      ) as active_users_7d,
      (select count(*) from public.connected_accounts account_row
        where account_row.organization_id = base.id and account_row.deleted_at is null
          and account_row.status::text <> 'DISABLED'
          and (account_row.status::text in ('ERROR', 'DISCONNECTED') or account_row.last_error_code is not null)
      ) as failing_connections,
      (select max(audit_row.created_at) from public.audit_logs audit_row
        where audit_row.organization_id = base.id) as last_activity_at
    from base
  ), scored as materialized (
    select signals.*,
      (signals.deleted_at is null and signals.status::text in ('ACTIVE', 'SUPPORT_MAINTENANCE')) as live,
      array_remove(array[
        case when signals.failing_connections > 0
          then signals.failing_connections || ' failing connection' || case when signals.failing_connections > 1 then 's' else '' end end,
        case when signals.deleted_at is null and signals.status::text in ('ACTIVE', 'SUPPORT_MAINTENANCE')
               and signals.credit_balance <= 0 then 'Out of Credits'
             when signals.deleted_at is null and signals.status::text in ('ACTIVE', 'SUPPORT_MAINTENANCE')
               and signals.credit_balance < low_threshold then 'Low on Credits' end,
        case when signals.deleted_at is null and signals.status::text in ('ACTIVE', 'SUPPORT_MAINTENANCE')
               and (signals.last_sign_in_at is null or signals.last_sign_in_at < now() - interval '7 days')
          then 'Nobody signed in for 7 days' end,
        case when signals.status::text = 'UNDER_REVIEW' then 'Waiting for your review' end,
        case when signals.status::text = 'SUSPENDED' then 'Suspended' end
      ], null) as reasons
    from signals
  ), graded as materialized (
    select scored.*,
      case
        when scored.deleted_at is not null then 'NONE'
        when scored.failing_connections > 0 or scored.status::text = 'SUSPENDED'
          or (scored.live and scored.credit_balance <= 0) then 'RED'
        when cardinality(scored.reasons) > 0 then 'AMBER'
        when scored.live then 'GREEN'
        else 'NONE'
      end as health
    from scored
  ), viewed as materialized (
    select graded.* from graded
    where view_key = 'ALL'
      or (view_key = 'ATTENTION' and graded.health in ('RED', 'AMBER'))
      or (view_key = 'QUIET' and graded.live
          and (graded.last_sign_in_at is null or graded.last_sign_in_at < now() - interval '7 days'))
      or (view_key = 'LOW_CREDITS' and graded.live and graded.credit_balance < low_threshold)
      or (view_key = 'ONBOARDING' and graded.deleted_at is null
          and graded.status::text in ('ONBOARDING', 'CHANGES_REQUIRED', 'UNDER_REVIEW'))
      or (view_key = 'SUSPENDED' and graded.deleted_at is null and graded.status::text = 'SUSPENDED')
  ), counted as (
    select count(*) as n from viewed
  ), page_rows as materialized (
    select viewed.*,
      row_number() over (order by
        case when sort_key = 'health' then
          case viewed.health when 'RED' then 0 when 'AMBER' then 1 when 'GREEN' then 2 else 3 end end asc,
        case when sort_key = 'activity_desc' then viewed.last_activity_at end desc nulls last,
        case when sort_key = 'credits_desc' then viewed.credit_balance end desc,
        case when sort_key = 'credits_asc' then viewed.credit_balance end asc,
        case when sort_key = 'users_desc' then viewed.user_count end desc,
        case when sort_key = 'name_asc' then viewed.name end asc,
        case when sort_key = 'name_desc' then viewed.name end desc,
        case when sort_key = 'created_asc' then viewed.created_at end asc,
        viewed.created_at desc,
        viewed.id) as sort_rank
    from viewed
    order by sort_rank
    limit page_size offset (page_number - 1) * page_size
  )
  select
    (select n from counted),
    coalesce(jsonb_agg(jsonb_build_object(
      'id', page_rows.id,
      'name', page_rows.name,
      'slug', page_rows.slug,
      'legal_name', page_rows.legal_name,
      'status', page_rows.status,
      'created_at', page_rows.created_at,
      'deleted_at', page_rows.deleted_at,
      'primary_phone', page_rows.primary_phone,
      'contact_email', page_rows.contact_email,
      'state', page_rows.state,
      'city', page_rows.city,
      'owner', (
        select jsonb_build_object('id', owner_row.id, 'full_name', owner_row.full_name,
          'email', owner_row.email, 'phone', owner_row.phone)
        from public.profiles owner_row where owner_row.id = page_rows.primary_owner_id
      ),
      'plan', (
        select jsonb_build_object('id', plan_row.id, 'name', plan_row.name,
          'max_users', plan_row.max_users, 'max_branches', plan_row.max_branches)
        from public.subscription_plans plan_row where plan_row.id = page_rows.plan_id
      ),
      'branch_count', page_rows.branch_count,
      'user_count', page_rows.user_count,
      'max_users', (
        select plan_row.max_users from public.subscription_plans plan_row where plan_row.id = page_rows.plan_id
      ),
      'max_branches', coalesce(page_rows.max_branches, (
        select plan_row.max_branches from public.subscription_plans plan_row where plan_row.id = page_rows.plan_id
      )),
      'module_count', (
        select count(*) from public.organization_module_entitlements entitlement_row
        where entitlement_row.organization_id = page_rows.id and entitlement_row.enabled
          and (entitlement_row.valid_until is null or entitlement_row.valid_until > now())
      ),
      'credit_balance', page_rows.credit_balance,
      'low_credit_threshold', low_threshold,
      'last_activity_at', page_rows.last_activity_at,
      'last_sign_in_at', page_rows.last_sign_in_at,
      'active_users_7d', page_rows.active_users_7d,
      'failing_connections', page_rows.failing_connections,
      'health', page_rows.health,
      'health_reasons', to_jsonb(page_rows.reasons),
      'leads_30d', (
        select count(*) from public.leads lead_row
        where lead_row.organization_id = page_rows.id and lead_row.created_at > now() - interval '30 days'
      ),
      'leads_weekly', (
        select jsonb_agg(week_count order by week_start)
        from (
          select week_start, (
            select count(*) from public.leads lead_row
            where lead_row.organization_id = page_rows.id
              and lead_row.created_at >= week_start and lead_row.created_at < week_start + interval '7 days'
          ) as week_count
          from generate_series(date_trunc('week', now()) - interval '7 weeks', date_trunc('week', now()),
                               interval '1 week') week_start
        ) weeks
      ),
      'onboarding', case when page_rows.deleted_at is null
          and page_rows.status::text in ('ONBOARDING', 'CHANGES_REQUIRED', 'UNDER_REVIEW') then (
        select jsonb_build_object(
          -- Under review means every step was finished and submitted.
          'steps_done', case when page_rows.status::text = 'UNDER_REVIEW' then 7 else
            (case when draft_row.data ? 'organization_name' and draft_row.data ? 'legal_name' then 1 else 0 end)
            + (case when draft_row.data ? 'registered_address' then 1 else 0 end)
            + (case when draft_row.data ? 'authorized_contact' then 1 else 0 end)
            + (case when draft_row.data ? 'dealer' then 1 else 0 end)
            + (case when draft_row.data ? 'billing' then 1 else 0 end)
            + (case when required_docs.total > 0 and required_docs.uploaded >= required_docs.total then 1 else 0 end)
            end,
          'steps_total', 7,
          'documents_uploaded', required_docs.uploaded,
          'documents_required', required_docs.total)
        from (select 1) one_row
        left join public.organization_onboarding_drafts draft_row on draft_row.organization_id = page_rows.id
        cross join lateral (
          select count(*) as total,
            count(*) filter (where coalesce(draft_row.documents, '{}'::jsonb) ? type_row.key
              or exists (select 1 from public.organization_onboarding_documents document_row
                         where document_row.organization_id = page_rows.id
                           and document_row.document_type = type_row.key)) as uploaded
          from public.platform_onboarding_document_types type_row
          where type_row.active and type_row.required
        ) required_docs
      ) end
    ) order by page_rows.sort_rank), '[]'::jsonb)
  into total_count, rows_data
  from page_rows;

  -- Counts for the quick-view tabs, over the same search and filters.
  with base as (
    select organization_row.id, organization_row.status::text as status, organization_row.deleted_at,
      coalesce((select balance_row.balance from public.credit_balances balance_row
        where balance_row.organization_id = organization_row.id and balance_row.ledger_kind = 'AI'), 0) as balance,
      (select max(user_row.last_sign_in_at) from public.profiles profile_row
        join auth.users user_row on user_row.id = profile_row.id
        where profile_row.organization_id = organization_row.id and profile_row.deleted_at is null) as last_sign_in_at,
      exists (select 1 from public.connected_accounts account_row
        where account_row.organization_id = organization_row.id and account_row.deleted_at is null
          and account_row.status::text <> 'DISABLED'
          and (account_row.status::text in ('ERROR', 'DISCONNECTED') or account_row.last_error_code is not null)) as failing
    from public.organizations organization_row
    where organization_row.deleted_at is null
      and (target_plan_id is null or organization_row.plan_id = target_plan_id)
      and (search_text is null or organization_row.name ilike '%' || search_text || '%'
           or organization_row.slug ilike '%' || search_text || '%')
  ), flags as (
    select base.*,
      base.status in ('ACTIVE', 'SUPPORT_MAINTENANCE') as live,
      base.status in ('ACTIVE', 'SUPPORT_MAINTENANCE')
        and (base.last_sign_in_at is null or base.last_sign_in_at < now() - interval '7 days') as quiet
    from base
  )
  select jsonb_build_object(
    'ALL', (select count(*) from flags),
    'ATTENTION', (select count(*) from flags where failing or status in ('SUSPENDED', 'UNDER_REVIEW')
                    or quiet or (live and balance < low_threshold)),
    'QUIET', (select count(*) from flags where quiet),
    'LOW_CREDITS', (select count(*) from flags where live and balance < low_threshold),
    'ONBOARDING', (select count(*) from flags where status in ('ONBOARDING', 'CHANGES_REQUIRED', 'UNDER_REVIEW')),
    'SUSPENDED', (select count(*) from flags where status = 'SUSPENDED')
  ) into view_counts;

  return jsonb_build_object('rows', rows_data, 'total', coalesce(total_count, 0), 'view_counts', view_counts);
end;
$function$;
revoke all on function public.get_platform_dealership_page(text, text, uuid, text, date, date, text, integer, integer, text) from public, anon;
grant execute on function public.get_platform_dealership_page(text, text, uuid, text, date, date, text, integer, integer, text) to authenticated;

-- A Credit grant's reason must say something: at least one letter, not only digits.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.grant_platform_credits(uuid, text, bigint, text, text, timestamptz, uuid)'::regprocedure);
  old_text text := $o$    or char_length(normalized_reason) not between 5 and 500$o$;
  new_text text := $n$    or char_length(normalized_reason) not between 5 and 500
    or normalized_reason !~ '[[:alpha:]]{2,}'$n$;
begin
  if position($c$normalized_reason !~ '[[:alpha:]]{2,}'$c$ in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'grant_platform_credits anchor not found: reason check not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
