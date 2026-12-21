-- Digital Marketing desk reads (owner plan 2026-12-17): the dashboard, Lead Analytics (by day,
-- quality, branch & model, response, alerts), Ads (Meta + Google), the Content Planner calendar,
-- a post group, the approvals queue, My Performance and Settings. Everything is counted in SQL
-- for the caller's branches; the browser never counts rows.

select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- Google Ads (and later Meta) metric syncs: last run and why it failed, kept apart from the
-- lead connection so a metrics problem never marks lead ingestion as failing.
create table if not exists public.marketing_ad_syncs (
  connected_account_id uuid primary key references public.connected_accounts(id),
  organization_id uuid not null references public.organizations(id),
  provider text not null check (provider in ('GOOGLE_ADS', 'META')),
  last_attempt_at timestamptz,
  last_synced_at timestamptz,
  last_error_code text check (last_error_code is null or char_length(last_error_code) <= 80),
  sync_requested_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.marketing_ad_syncs enable row level security;
revoke all on table public.marketing_ad_syncs from anon, authenticated;

-- ------------------------------------------------------------------ helpers
-- Branches the caller can read marketing numbers for; null in the array stands for leads and
-- campaigns with no branch, which only organisation-wide people see.
create or replace function app_private.marketing_branch_scope(target_organization_id uuid, target_branch_id uuid)
returns uuid[]
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  branches uuid[];
begin
  if target_branch_id is not null then
    if not app_private.can_access_branch(target_organization_id, target_branch_id) then
      raise exception using errcode = '42501', message = 'MARKETING_SCOPE_DENIED';
    end if;
    return array[target_branch_id];
  end if;
  select coalesce(array_agg(branch_row.id), '{}') into branches
  from public.branches branch_row
  where branch_row.organization_id = target_organization_id
    and app_private.can_access_branch(target_organization_id, branch_row.id);
  if app_private.has_organization_wide_scope(target_organization_id) then
    branches := branches || array[null::uuid];
  end if;
  return branches;
end;
$$;
revoke all on function app_private.marketing_branch_scope(uuid, uuid) from public, anon, authenticated;

-- What a post group shows as: its own approval state, or how far its platform posts got.
create or replace function app_private.post_group_view_status(target_group_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when group_row.status <> 'APPROVED' then group_row.status
    when post_counts.total = 0 then 'APPROVED'
    when post_counts.published = post_counts.total then 'PUBLISHED'
    when post_counts.failed > 0 and post_counts.published > 0 then 'PARTLY_PUBLISHED'
    when post_counts.failed > 0 and post_counts.queued = 0 then 'FAILED'
    when post_counts.published > 0 then 'PUBLISHING'
    else 'SCHEDULED'
  end
  from public.social_post_groups group_row
  cross join lateral (
    select count(*) filter (where post_row.status <> 'CANCELLED') as total,
      count(*) filter (where post_row.status = 'PUBLISHED') as published,
      count(*) filter (where post_row.status = 'FAILED') as failed,
      count(*) filter (where post_row.status = 'PUBLISH_REQUESTED') as queued
    from public.social_posts post_row
    where post_row.group_id = group_row.id and post_row.deleted_at is null
  ) post_counts
  where group_row.id = target_group_id;
$$;
revoke all on function app_private.post_group_view_status(uuid) from public, anon, authenticated;

-- The connection a canonical lead source arrives through, for health on Lead Analytics.
create or replace function app_private.marketing_source_provider(target_source text)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select case target_source
    when 'Facebook' then array['meta']
    when 'Instagram' then array['meta']
    when 'Google Ads' then array['google_ads']
    when 'Website' then array['website']
    when 'WhatsApp Business' then array['whatsapp_cloud']
    when 'CarDekho' then array['cardekho']
    when 'CarWale' then array['carwale']
    when 'Justdial' then array['justdial']
    when 'IndiaMART' then array['indiamart']
    else '{}'::text[]
  end;
$$;

-- Each ad campaign the caller may see, with its spend and the CRM leads it brought, for a period.
-- A campaign from a dealership-wide ad account has no branch; the Digital Marketing desk (and
-- organisation-wide people) see it. Leads still count only from branches the caller can see.
create or replace function app_private.marketing_campaign_figures(target_organization_id uuid, target_scope uuid[],
  target_from date, target_to date)
returns table(stat_campaign_id uuid, stat_spend numeric, stat_impressions bigint, stat_clicks bigint,
  stat_provider_leads bigint, stat_conversions numeric, stat_reach bigint, stat_last_metric_date date,
  stat_leads bigint, stat_qualified bigint, stat_bookings bigint)
language sql
stable
security definer
set search_path = ''
as $$
  with visible as (
    select campaign_row.id, lower(btrim(campaign_row.name)) as name_key,
      lower(btrim(coalesce(campaign_row.external_campaign_id, ''))) as external_key, campaign_row.branch_id
    from public.marketing_campaigns campaign_row
    where campaign_row.organization_id = target_organization_id and campaign_row.deleted_at is null
      and (campaign_row.branch_id = any(target_scope)
           or (campaign_row.branch_id is null
               and (array_position(target_scope, null::uuid) is not null
                    or app_private.is_marketing_desk(target_organization_id))))
  )
  select visible.id, metric_totals.spend, metric_totals.impressions, metric_totals.clicks,
    metric_totals.provider_leads, metric_totals.conversions, metric_totals.reach, metric_totals.last_metric_date,
    coalesce(lead_totals.leads, 0), coalesce(lead_totals.qualified, 0), coalesce(lead_totals.bookings, 0)
  from visible
  left join lateral (
    select sum(metric_row.spend_amount) as spend, sum(metric_row.impressions)::bigint as impressions,
      sum(metric_row.clicks)::bigint as clicks, sum(metric_row.provider_leads)::bigint as provider_leads,
      sum(metric_row.conversions) as conversions, sum(metric_row.reach)::bigint as reach,
      max(metric_row.metric_date) as last_metric_date
    from public.marketing_campaign_daily_metrics metric_row
    where metric_row.organization_id = target_organization_id and metric_row.campaign_id = visible.id
      and metric_row.metric_date between target_from and target_to
  ) metric_totals on true
  left join lateral (
    select count(*) as leads,
      count(*) filter (where lead_row.lifecycle_status in ('Qualified', 'Appointment Scheduled', 'Transferred to Sales')) as qualified,
      count(*) filter (where exists (select 1 from public.bookings booking_row
        where booking_row.lead_id = lead_row.id and booking_row.deleted_at is null)) as bookings
    from public.leads lead_row
    where lead_row.organization_id = target_organization_id and lead_row.deleted_at is null
      and lead_row.campaign is not null
      and lower(btrim(lead_row.campaign)) in (visible.name_key, nullif(visible.external_key, ''))
      and (visible.branch_id is null or lead_row.branch_id is null or lead_row.branch_id = visible.branch_id)
      and (lead_row.branch_id = any(target_scope)
           or (lead_row.branch_id is null and array_position(target_scope, null::uuid) is not null))
      and lead_row.created_at >= (target_from::timestamp at time zone 'Asia/Kolkata')
      and lead_row.created_at < ((target_to + 1)::timestamp at time zone 'Asia/Kolkata')
  ) lead_totals on true;
$$;
revoke all on function app_private.marketing_campaign_figures(uuid, uuid[], date, date) from public, anon, authenticated;

-- ------------------------------------------------------------------ dashboard
create or replace function public.get_marketing_dashboard(target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  scope uuid[];
  local_today date := (now() at time zone 'Asia/Kolkata')::date;
  month_start date := date_trunc('month', (now() at time zone 'Asia/Kolkata'))::date;
  week_start date := date_trunc('week', (now() at time zone 'Asia/Kolkata'))::date;
  result jsonb;
begin
  scope := app_private.marketing_branch_scope(organization, target_branch_id);
  with scoped as materialized (
    select lead_row.id, lead_row.source, (lead_row.created_at at time zone 'Asia/Kolkata')::date as day
    from public.leads lead_row
    where lead_row.organization_id = organization and lead_row.deleted_at is null
      and lead_row.created_at >= ((local_today - 30)::timestamp at time zone 'Asia/Kolkata')
      and (lead_row.branch_id = any(scope) or (lead_row.branch_id is null and array_position(scope, null::uuid) is not null))
  ), month_leads as (
    select count(*) as leads from public.leads lead_row
    where lead_row.organization_id = organization and lead_row.deleted_at is null
      and lead_row.created_at >= (month_start::timestamp at time zone 'Asia/Kolkata')
      and (lead_row.branch_id = any(scope) or (lead_row.branch_id is null and array_position(scope, null::uuid) is not null))
  ), top_sources as (
    select source from scoped group by source order by count(*) desc, source limit 6
  ), days as (
    select generate_series(local_today - 29, local_today, interval '1 day')::date as day
  ), stats as (
    select * from app_private.marketing_campaign_figures(organization, scope, month_start, local_today)
  ), spend as (
    select sum(stat_spend) as spend, sum(stat_leads) filter (where stat_spend is not null) as paid_leads
    from stats
  ), marketing_bookings as (
    select count(*) as bookings from public.bookings booking_row
    join public.leads lead_row on lead_row.id = booking_row.lead_id
    where booking_row.organization_id = organization and booking_row.deleted_at is null
      and booking_row.created_at >= (month_start::timestamp at time zone 'Asia/Kolkata')
      and lead_row.source not in ('Manual', 'Walk-in', 'Other')
      and (booking_row.branch_id = any(scope) or (booking_row.branch_id is null and array_position(scope, null::uuid) is not null))
  ), approvals as (
    select approval_row.* from public.marketing_approval_requests approval_row
    where approval_row.organization_id = organization and approval_row.status = 'PENDING'
      and (approval_row.branch_id = any(scope) or (approval_row.branch_id is null and array_position(scope, null::uuid) is not null))
  ), failed_posts as (
    select post_row.id, post_row.platform, post_row.group_id, post_row.safe_error_code, post_row.updated_at,
      coalesce(group_row.title, left(post_row.content, 80)) as title
    from public.social_posts post_row
    left join public.social_post_groups group_row on group_row.id = post_row.group_id
    where post_row.organization_id = organization and post_row.deleted_at is null and post_row.status = 'FAILED'
      and post_row.updated_at >= now() - interval '14 days'
      and (post_row.branch_id = any(scope) or (post_row.branch_id is null and array_position(scope, null::uuid) is not null))
  ), quiet as (
    select alert_row.*, branch_row.name as branch_name
    from public.marketing_source_alerts alert_row
    left join public.branches branch_row on branch_row.id = alert_row.branch_id
    where alert_row.organization_id = organization and alert_row.resolved_at is null
      and alert_row.alert_date >= local_today - 1
      and (alert_row.branch_id = any(scope) or (alert_row.branch_id is null and array_position(scope, null::uuid) is not null))
  ), rejected as (
    select group_row.id, group_row.title, group_row.rejection_reason, group_row.updated_at
    from public.social_post_groups group_row
    where group_row.organization_id = organization and group_row.deleted_at is null
      and group_row.status = 'REJECTED' and group_row.created_by = auth.uid()
      and group_row.updated_at >= now() - interval '14 days'
  )
  select jsonb_build_object(
    'is_lead', app_private.is_marketing_lead(organization),
    'viewer_id', auth.uid(),
    'kpis', jsonb_build_object(
      'leads_today', (select count(*) from scoped where day = local_today),
      'leads_yesterday', (select count(*) from scoped where day = local_today - 1),
      'leads_month', (select leads from month_leads),
      'ad_spend_month', (select spend from spend),
      'cost_per_lead', (select case when spend is null or coalesce(paid_leads, 0) = 0 then null
                          else round(spend / paid_leads, 2) end from spend),
      'bookings_month', (select bookings from marketing_bookings),
      'posts_this_week', (select count(*) from public.social_posts post_row
        where post_row.organization_id = organization and post_row.deleted_at is null
          and post_row.status = 'PUBLISHED'
          and post_row.published_at >= (week_start::timestamp at time zone 'Asia/Kolkata')
          and (post_row.branch_id = any(scope) or (post_row.branch_id is null and array_position(scope, null::uuid) is not null))),
      'scheduled_this_week', (select count(*) from public.social_post_groups group_row
        where group_row.organization_id = organization and group_row.deleted_at is null
          and group_row.status in ('APPROVED', 'PENDING_APPROVAL')
          and group_row.scheduled_for >= now() and group_row.scheduled_for < now() + interval '7 days'
          and (group_row.branch_id = any(scope) or (group_row.branch_id is null and array_position(scope, null::uuid) is not null))),
      'approvals_waiting', (select count(*) from approvals),
      'quiet_sources', (select count(*) from quiet)
    ),
    'attention', coalesce((
      select jsonb_agg(item order by item ->> 'rank', item ->> 'when' desc) from (
      select item from (
        select jsonb_build_object('rank', '1', 'kind', 'APPROVAL', 'id', id, 'resource_kind', kind,
          'resource_id', resource_id, 'title', title, 'when', requested_at,
          'label', 'Waiting for approval') as item
        from approvals
        union all
        select jsonb_build_object('rank', '2', 'kind', 'QUIET_SOURCE', 'id', id, 'title',
          source || coalesce(' · ' || branch_name, ''), 'when', created_at,
          'label', 'No lead for ' || quiet_hours || ' hours (usually ' || average_daily || ' a day)')
        from quiet
        union all
        select jsonb_build_object('rank', '3', 'kind', 'FAILED_POST', 'id', id, 'resource_id', group_id,
          'title', title, 'when', updated_at,
          'label', initcap(replace(lower(platform), '_', ' ')) || ' post did not go out; open it to see why')
        from failed_posts
        union all
        select jsonb_build_object('rank', '4', 'kind', 'REJECTED', 'id', id, 'resource_id', id,
          'title', title, 'when', updated_at, 'label', 'Rejected: ' || coalesce(rejection_reason, ''))
        from rejected
      ) items order by item ->> 'rank', item ->> 'when' desc limit 12) top_items), '[]'::jsonb),
    'leads_by_day', jsonb_build_object(
      'dates', (select jsonb_agg(to_char(day, 'YYYY-MM-DD') order by day) from days),
      'series', coalesce((
        select jsonb_agg(jsonb_build_object('source', top_row.source, 'values', (
          select jsonb_agg((select count(*) from scoped where scoped.source = top_row.source and scoped.day = days.day)
            order by days.day) from days))) from top_sources top_row), '[]'::jsonb)),
    'source_share', coalesce((
      select jsonb_agg(jsonb_build_object('name', source, 'value', leads) order by leads desc)
      from (select lead_row.source, count(*) as leads from public.leads lead_row
            where lead_row.organization_id = organization and lead_row.deleted_at is null
              and lead_row.created_at >= (month_start::timestamp at time zone 'Asia/Kolkata')
              and (lead_row.branch_id = any(scope) or (lead_row.branch_id is null and array_position(scope, null::uuid) is not null))
            group by lead_row.source) share), '[]'::jsonb),
    'spend_vs_leads', coalesce((
      select jsonb_agg(jsonb_build_object('name', platform_name, 'value', spend, 'secondary', leads)
        order by spend desc nulls last)
      from (select case campaign_row.platform when 'META' then 'Meta' when 'GOOGLE_ADS' then 'Google Ads'
                     else initcap(campaign_row.platform) end as platform_name,
              sum(stat_row.stat_spend) as spend, sum(stat_row.stat_leads) as leads
            from stats stat_row join public.marketing_campaigns campaign_row on campaign_row.id = stat_row.stat_campaign_id
            group by 1 having sum(stat_row.stat_spend) is not null) platform_rows), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_marketing_dashboard(uuid) from public, anon;
grant execute on function public.get_marketing_dashboard(uuid) to authenticated;

-- ------------------------------------------------------------------ lead analytics
create or replace function public.get_lead_analytics(
  target_tab text, target_from date, target_to date, target_branch_id uuid default null,
  target_sources text[] default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  tab text := upper(btrim(coalesce(target_tab, 'BY_DAY')));
  scope uuid[];
  local_today date := (now() at time zone 'Asia/Kolkata')::date;
  range_from date := coalesce(target_from, local_today - 29);
  range_to date := coalesce(target_to, local_today);
  span integer;
  previous_from date;
  result jsonb;
begin
  if tab not in ('BY_DAY', 'QUALITY', 'BRANCH_MODEL', 'RESPONSE', 'ALERTS') or range_to < range_from
     or range_to - range_from > 400 or coalesce(array_length(target_sources, 1), 0) > 12 then
    raise exception using errcode = '22023', message = 'INVALID_LEAD_ANALYTICS_QUERY';
  end if;
  if not app_private.has_permission(organization, 'lead.view') then
    raise exception using errcode = '42501', message = 'LEAD_VIEW_PERMISSION_REQUIRED';
  end if;
  scope := app_private.marketing_branch_scope(organization, target_branch_id);
  span := range_to - range_from + 1;
  previous_from := range_from - span;

  if tab = 'BY_DAY' then
    with period as materialized (
      select lead_row.source, lead_row.campaign, (lead_row.created_at at time zone 'Asia/Kolkata')::date as day,
        lead_row.lifecycle_status, lead_row.id
      from public.leads lead_row
      where lead_row.organization_id = organization and lead_row.deleted_at is null
        and lead_row.created_at >= (least(previous_from, date_trunc('month', local_today::timestamp)::date - 1)::timestamp
                                    at time zone 'Asia/Kolkata')
        and (lead_row.branch_id = any(scope) or (lead_row.branch_id is null and array_position(scope, null::uuid) is not null))
    ), source_rows as (
      select source,
        count(*) filter (where day = local_today) as today,
        count(*) filter (where day = local_today - 1) as yesterday,
        count(*) filter (where day >= date_trunc('week', local_today::timestamp)::date) as this_week,
        count(*) filter (where day >= date_trunc('month', local_today::timestamp)::date) as this_month,
        count(*) filter (where day between range_from and range_to) as period,
        count(*) filter (where day between previous_from and range_from - 1) as previous
      from period group by source
    ), chosen as (
      select source from source_rows
      where target_sources is null or source = any(target_sources)
      order by period desc, source limit 6
    ), days as (
      select generate_series(range_from, range_to, interval '1 day')::date as day
    )
    select jsonb_build_object(
      'tab', tab, 'from', range_from, 'to', range_to,
      'totals', jsonb_build_object(
        'today', (select coalesce(sum(today), 0) from source_rows),
        'yesterday', (select coalesce(sum(yesterday), 0) from source_rows),
        'this_week', (select coalesce(sum(this_week), 0) from source_rows),
        'this_month', (select coalesce(sum(this_month), 0) from source_rows),
        'period', (select coalesce(sum(period), 0) from source_rows),
        'previous', (select coalesce(sum(previous), 0) from source_rows)),
      'sources', coalesce((select jsonb_agg(jsonb_build_object('source', source, 'today', today,
          'yesterday', yesterday, 'this_week', this_week, 'this_month', this_month, 'period', period,
          'previous', previous,
          'change_pct', case when previous = 0 then null else round((period - previous) * 100.0 / previous, 1) end)
        order by period desc, source) from source_rows where period > 0 or previous > 0 or this_month > 0), '[]'::jsonb),
      'dates', (select jsonb_agg(to_char(day, 'YYYY-MM-DD') order by day) from days),
      'series', coalesce((select jsonb_agg(jsonb_build_object('source', chosen.source, 'values', (
          select jsonb_agg((select count(*) from period where period.source = chosen.source and period.day = days.day)
            order by days.day) from days))) from chosen), '[]'::jsonb),
      'campaigns', coalesce((select jsonb_agg(row_data order by (row_data ->> 'leads')::int desc) from (
          select jsonb_build_object('source', source, 'campaign', campaign, 'leads', count(*),
            'qualified', count(*) filter (where lifecycle_status in ('Qualified', 'Appointment Scheduled', 'Transferred to Sales')),
            'bookings', count(*) filter (where exists (select 1 from public.bookings booking_row
              where booking_row.lead_id = period.id and booking_row.deleted_at is null))) as row_data
          from period where day between range_from and range_to and campaign is not null
          group by source, campaign order by count(*) desc limit 25) campaign_rows), '[]'::jsonb)
    ) into result;

  elsif tab = 'QUALITY' then
    with period as materialized (
      select lead_row.*
      from public.leads lead_row
      where lead_row.organization_id = organization and lead_row.deleted_at is null
        and lead_row.created_at >= (range_from::timestamp at time zone 'Asia/Kolkata')
        and lead_row.created_at < ((range_to + 1)::timestamp at time zone 'Asia/Kolkata')
        and (lead_row.branch_id = any(scope) or (lead_row.branch_id is null and array_position(scope, null::uuid) is not null))
    ), marks as materialized (
      select period.id, period.source, period.lifecycle_status, period.lost_reason,
        period.first_contacted_at is not null or period.lifecycle_status <> 'New' as contacted,
        period.duplicate_of_lead_id is not null as duplicate,
        exists (select 1 from public.test_drives drive_row where drive_row.lead_id = period.id) as test_drive,
        exists (select 1 from public.quotations quotation_row where quotation_row.lead_id = period.id
                and quotation_row.deleted_at is null) as quotation,
        exists (select 1 from public.bookings booking_row where booking_row.lead_id = period.id
                and booking_row.deleted_at is null) as booking
      from period
    ), spend as (
      select campaign_row.canonical_source as source, sum(stat_row.stat_spend) as spend
      from app_private.marketing_campaign_figures(organization, scope, range_from, range_to) stat_row
      join public.marketing_campaigns campaign_row on campaign_row.id = stat_row.stat_campaign_id
      where stat_row.stat_spend is not null
      group by campaign_row.canonical_source
    ), source_rows as (
      select marks.source, count(*) as leads,
        count(*) filter (where contacted) as contacted,
        count(*) filter (where lifecycle_status in ('Qualified', 'Appointment Scheduled', 'Transferred to Sales') or booking) as qualified,
        count(*) filter (where test_drive) as test_drives,
        count(*) filter (where quotation) as quotations,
        count(*) filter (where booking) as bookings,
        count(*) filter (where lifecycle_status = 'Lost') as lost,
        count(*) filter (where duplicate) as duplicates
      from marks group by marks.source
    ), funnel_rows as (
      select * from marks where target_sources is null or source = any(target_sources)
    )
    select jsonb_build_object(
      'tab', tab, 'from', range_from, 'to', range_to,
      'sources', coalesce((select jsonb_agg(jsonb_build_object('source', source_rows.source, 'leads', leads,
          'contacted', contacted, 'qualified', qualified, 'test_drives', test_drives, 'quotations', quotations,
          'bookings', bookings, 'lost', lost,
          'conversion', round(bookings * 100.0 / nullif(leads, 0), 1),
          'duplicates_pct', round(duplicates * 100.0 / nullif(leads, 0), 1),
          'spend', spend.spend,
          'cost_per_lead', case when spend.spend is null then null else round(spend.spend / nullif(leads, 0), 2) end,
          'cost_per_booking', case when spend.spend is null or bookings = 0 then null else round(spend.spend / bookings, 2) end,
          'lost_reasons', coalesce((select jsonb_agg(jsonb_build_object('reason', reason, 'count', total) order by total desc)
            from (select coalesce(nullif(btrim(marks.lost_reason), ''), 'Not given') as reason, count(*) as total
                  from marks where marks.source = source_rows.source and marks.lifecycle_status = 'Lost'
                  group by 1 order by 2 desc limit 3) reasons), '[]'::jsonb))
        order by leads desc) from source_rows left join spend on spend.source = source_rows.source), '[]'::jsonb),
      'funnel', jsonb_build_array(
        jsonb_build_object('name', 'Leads', 'value', (select count(*) from funnel_rows)),
        jsonb_build_object('name', 'Contacted', 'value', (select count(*) from funnel_rows where contacted)),
        jsonb_build_object('name', 'Qualified', 'value', (select count(*) from funnel_rows
          where lifecycle_status in ('Qualified', 'Appointment Scheduled', 'Transferred to Sales') or booking)),
        jsonb_build_object('name', 'Test drive', 'value', (select count(*) from funnel_rows where test_drive)),
        jsonb_build_object('name', 'Quotation', 'value', (select count(*) from funnel_rows where quotation)),
        jsonb_build_object('name', 'Booking', 'value', (select count(*) from funnel_rows where booking)))
    ) into result;

  elsif tab = 'BRANCH_MODEL' then
    with period as materialized (
      select lead_row.source, lead_row.branch_id, coalesce(nullif(btrim(lead_row.interested_model), ''), 'Not given') as model,
        exists (select 1 from public.bookings booking_row where booking_row.lead_id = lead_row.id
                and booking_row.deleted_at is null) as booking
      from public.leads lead_row
      where lead_row.organization_id = organization and lead_row.deleted_at is null
        and lead_row.created_at >= (range_from::timestamp at time zone 'Asia/Kolkata')
        and lead_row.created_at < ((range_to + 1)::timestamp at time zone 'Asia/Kolkata')
        and (lead_row.branch_id = any(scope) or (lead_row.branch_id is null and array_position(scope, null::uuid) is not null))
        and (target_sources is null or lead_row.source = any(target_sources))
    )
    select jsonb_build_object(
      'tab', tab, 'from', range_from, 'to', range_to,
      'by_branch', coalesce((select jsonb_agg(jsonb_build_object('branch', coalesce(branch_row.name, 'No branch'),
          'source', period_rows.source, 'leads', period_rows.leads, 'bookings', period_rows.bookings)
          order by branch_row.name nulls last, period_rows.leads desc)
        from (select branch_id, source, count(*) as leads, count(*) filter (where booking) as bookings
              from period group by branch_id, source) period_rows
        left join public.branches branch_row on branch_row.id = period_rows.branch_id), '[]'::jsonb),
      'branch_chart', coalesce((select jsonb_agg(jsonb_build_object('name', coalesce(branch_row.name, 'No branch'),
          'value', totals.leads, 'secondary', totals.bookings) order by totals.leads desc)
        from (select branch_id, count(*) as leads, count(*) filter (where booking) as bookings from period group by branch_id) totals
        left join public.branches branch_row on branch_row.id = totals.branch_id), '[]'::jsonb),
      'by_model', coalesce((select jsonb_agg(jsonb_build_object('model', model, 'source', source, 'leads', leads,
          'bookings', bookings) order by model, leads desc)
        from (select model, source, count(*) as leads, count(*) filter (where booking) as bookings from period
              where model in (select model from period group by model order by count(*) desc limit 10)
              group by model, source) model_rows), '[]'::jsonb),
      'model_chart', coalesce((select jsonb_agg(jsonb_build_object('name', model, 'value', leads, 'secondary', bookings)
          order by leads desc)
        from (select model, count(*) as leads, count(*) filter (where booking) as bookings from period
              group by model order by count(*) desc limit 10) top_models), '[]'::jsonb)
    ) into result;

  elsif tab = 'RESPONSE' then
    with period as materialized (
      select lead_row.source, lead_row.created_at, lead_row.first_contacted_at, lead_row.sla_due_at,
        extract(epoch from (lead_row.first_contacted_at - lead_row.created_at)) / 60.0 as minutes
      from public.leads lead_row
      where lead_row.organization_id = organization and lead_row.deleted_at is null
        and lead_row.created_at >= (range_from::timestamp at time zone 'Asia/Kolkata')
        and lead_row.created_at < ((range_to + 1)::timestamp at time zone 'Asia/Kolkata')
        and (lead_row.branch_id = any(scope) or (lead_row.branch_id is null and array_position(scope, null::uuid) is not null))
    ), top_sources as (
      select source from period group by source order by count(*) desc limit 5
    )
    select jsonb_build_object(
      'tab', tab, 'from', range_from, 'to', range_to,
      'sources', coalesce((select jsonb_agg(jsonb_build_object('source', source, 'leads', leads,
          'contacted', contacted, 'not_contacted', leads - contacted,
          'median_minutes', median_minutes, 'average_minutes', average_minutes,
          'within_sla_pct', round(within_sla * 100.0 / nullif(with_sla, 0), 1),
          'sla_breaches', with_sla - within_sla) order by leads desc)
        from (select source, count(*) as leads, count(first_contacted_at) as contacted,
                round((percentile_cont(0.5) within group (order by minutes) filter (where minutes >= 0))::numeric, 0) as median_minutes,
                round((avg(minutes) filter (where minutes >= 0))::numeric, 0) as average_minutes,
                count(*) filter (where sla_due_at is not null and first_contacted_at is not null
                                 and first_contacted_at <= sla_due_at) as within_sla,
                count(*) filter (where sla_due_at is not null and (first_contacted_at is not null or sla_due_at < now())) as with_sla
              from period group by source) source_rows), '[]'::jsonb),
      'hours', (select jsonb_agg(lpad(hour::text, 2, '0') order by hour) from generate_series(0, 23) hour),
      'hour_series', coalesce((select jsonb_agg(jsonb_build_object('source', top_sources.source, 'values', (
          select jsonb_agg((select count(*) from period
            where period.source = top_sources.source
              and extract(hour from period.created_at at time zone 'Asia/Kolkata') = hour) order by hour)
          from generate_series(0, 23) hour))) from top_sources), '[]'::jsonb)
    ) into result;

  else
    select jsonb_build_object(
      'tab', tab, 'from', range_from, 'to', range_to,
      'open', coalesce((select jsonb_agg(jsonb_build_object('id', alert_row.id, 'source', alert_row.source,
          'branch', branch_row.name, 'alert_date', alert_row.alert_date, 'last_lead_at', alert_row.last_lead_at,
          'average_daily', alert_row.average_daily, 'quiet_hours', alert_row.quiet_hours)
          order by alert_row.created_at desc)
        from public.marketing_source_alerts alert_row
        left join public.branches branch_row on branch_row.id = alert_row.branch_id
        where alert_row.organization_id = organization and alert_row.resolved_at is null
          and (alert_row.branch_id = any(scope) or (alert_row.branch_id is null and array_position(scope, null::uuid) is not null))), '[]'::jsonb),
      'history', coalesce((select jsonb_agg(jsonb_build_object('id', alert_row.id, 'source', alert_row.source,
          'branch', branch_row.name, 'alert_date', alert_row.alert_date, 'resolved_at', alert_row.resolved_at,
          'average_daily', alert_row.average_daily) order by alert_row.created_at desc)
        from (select * from public.marketing_source_alerts
              where organization_id = organization and alert_date >= local_today - 30
              order by created_at desc limit 50) alert_row
        left join public.branches branch_row on branch_row.id = alert_row.branch_id
        where (alert_row.branch_id = any(scope) or (alert_row.branch_id is null and array_position(scope, null::uuid) is not null))), '[]'::jsonb),
      'connections', coalesce((select jsonb_agg(jsonb_build_object('id', account_row.id,
          'provider', account_row.provider_key, 'name', account_row.display_name, 'status', account_row.status,
          'last_sync_at', account_row.last_sync_at, 'last_error_code', account_row.last_error_code,
          'last_lead_at', (select max(lead_row.created_at) from public.leads lead_row
                           where lead_row.organization_id = organization and lead_row.connection_id = account_row.id))
          order by (account_row.status <> 'CONNECTED') desc, account_row.provider_key)
        from public.connected_accounts account_row
        where account_row.organization_id = organization and account_row.deleted_at is null
          and account_row.provider_key in ('meta', 'google_ads', 'website', 'whatsapp_cloud', 'cardekho', 'carwale',
                                           'justdial', 'indiamart')
          and account_row.status <> 'DISCONNECTED'), '[]'::jsonb)
    ) into result;
  end if;
  return result;
end;
$$;
revoke all on function public.get_lead_analytics(text, date, date, uuid, text[]) from public, anon;
grant execute on function public.get_lead_analytics(text, date, date, uuid, text[]) to authenticated;

-- ------------------------------------------------------------------ ads
create or replace function public.get_ad_campaigns_page(
  target_platform text, target_from date, target_to date, target_branch_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  platform_filter text := upper(btrim(coalesce(target_platform, 'ALL')));
  local_today date := (now() at time zone 'Asia/Kolkata')::date;
  range_from date := coalesce(target_from, local_today - 29);
  range_to date := coalesce(target_to, local_today);
  scope uuid[];
  result jsonb;
begin
  if platform_filter not in ('ALL', 'META', 'GOOGLE_ADS') or range_to < range_from or range_to - range_from > 400 then
    raise exception using errcode = '22023', message = 'INVALID_AD_QUERY';
  end if;
  scope := app_private.marketing_branch_scope(organization, target_branch_id);
  with campaigns as materialized (
    select campaign_row.*
    from public.marketing_campaigns campaign_row
    join app_private.marketing_campaign_figures(organization, scope, range_from, range_to) visible_row
      on visible_row.stat_campaign_id = campaign_row.id
    where campaign_row.platform in ('META', 'GOOGLE_ADS')
      and (platform_filter = 'ALL' or campaign_row.platform = platform_filter)
  ), stats as materialized (
    select stat_row.* from app_private.marketing_campaign_figures(organization, scope, range_from, range_to) stat_row
  ), rows as (
    select campaign_row.id, campaign_row.name, campaign_row.platform, campaign_row.status, campaign_row.budget_amount,
      campaign_row.currency_code, campaign_row.starts_on, campaign_row.ends_on, campaign_row.external_campaign_id,
      branch_row.name as branch_name,
      stats.stat_spend as spend, stats.stat_impressions as impressions, stats.stat_clicks as clicks,
      coalesce(stats.stat_leads, 0) as crm_leads, coalesce(stats.stat_qualified, 0) as qualified,
      coalesce(stats.stat_bookings, 0) as bookings, stats.stat_last_metric_date as last_metric_date,
      stats.stat_provider_leads as provider_leads, stats.stat_conversions as conversions, stats.stat_reach as reach
    from campaigns campaign_row
    left join stats on stats.stat_campaign_id = campaign_row.id
    left join public.branches branch_row on branch_row.id = campaign_row.branch_id
  ), daily as (
    select metric_row.metric_date, sum(metric_row.spend_amount) as spend, sum(metric_row.clicks) as clicks,
      sum(metric_row.impressions) as impressions
    from public.marketing_campaign_daily_metrics metric_row
    where metric_row.organization_id = organization and metric_row.campaign_id in (select id from campaigns)
      and metric_row.metric_date between range_from and range_to
    group by metric_row.metric_date
  ), daily_leads as (
    select (lead_row.created_at at time zone 'Asia/Kolkata')::date as day, count(*) as leads
    from public.leads lead_row
    where lead_row.organization_id = organization and lead_row.deleted_at is null
      and lead_row.created_at >= (range_from::timestamp at time zone 'Asia/Kolkata')
      and lead_row.created_at < ((range_to + 1)::timestamp at time zone 'Asia/Kolkata')
      and lead_row.campaign is not null
      and lower(btrim(lead_row.campaign)) in (select lower(btrim(name)) from campaigns
                                              union select lower(btrim(external_campaign_id)) from campaigns
                                              where external_campaign_id is not null)
      and (lead_row.branch_id = any(scope) or (lead_row.branch_id is null and array_position(scope, null::uuid) is not null))
    group by 1
  ), days as (
    select generate_series(range_from, range_to, interval '1 day')::date as day
  )
  select jsonb_build_object(
    'platform', platform_filter, 'from', range_from, 'to', range_to,
    'is_lead', app_private.is_marketing_lead(organization),
    'kpis', jsonb_build_object(
      'spend', (select sum(spend) from rows),
      'impressions', (select sum(impressions) from rows),
      'clicks', (select sum(clicks) from rows),
      'ctr', (select round(sum(clicks) * 100.0 / nullif(sum(impressions), 0), 2) from rows),
      'cpc', (select round(sum(spend) / nullif(sum(clicks), 0), 2) from rows where spend is not null),
      'crm_leads', (select coalesce(sum(crm_leads), 0) from rows),
      'provider_leads', (select sum(provider_leads) from rows),
      'bookings', (select coalesce(sum(bookings), 0) from rows),
      'cost_per_lead', (select round(sum(spend) / nullif(sum(crm_leads), 0), 2) from rows where spend is not null),
      'cost_per_booking', (select round(sum(spend) / nullif(sum(bookings), 0), 2) from rows where spend is not null),
      'active_campaigns', (select count(*) from rows where status = 'ACTIVE')),
    'campaigns', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'platform', rows.platform,
        'status', status, 'branch', branch_name, 'currency', currency_code, 'budget', budget_amount,
        'starts_on', starts_on, 'ends_on', ends_on, 'spend', spend, 'impressions', impressions, 'clicks', clicks,
        'ctr', round(clicks * 100.0 / nullif(impressions, 0), 2),
        'cpc', round(spend / nullif(clicks, 0), 2),
        'provider_leads', provider_leads, 'conversions', conversions, 'reach', reach,
        'crm_leads', crm_leads, 'qualified', qualified, 'bookings', bookings,
        'cost_per_lead', case when spend is null then null else round(spend / nullif(crm_leads, 0), 2) end,
        'cost_per_booking', case when spend is null then null else round(spend / nullif(bookings, 0), 2) end,
        'budget_used_pct', case when budget_amount is null or budget_amount = 0 or spend is null then null
                           else round(spend * 100.0 / budget_amount, 1) end,
        'last_metric_date', last_metric_date)
      order by spend desc nulls last, crm_leads desc, name) from rows), '[]'::jsonb),
    'dates', (select jsonb_agg(to_char(day, 'YYYY-MM-DD') order by day) from days),
    'daily', jsonb_build_object(
      'spend', (select jsonb_agg(daily.spend order by days.day) from days left join daily on daily.metric_date = days.day),
      'clicks', (select jsonb_agg(daily.clicks order by days.day) from days left join daily on daily.metric_date = days.day),
      'leads', (select jsonb_agg(coalesce(daily_leads.leads, 0) order by days.day)
                from days left join daily_leads on daily_leads.day = days.day)),
    'connections', coalesce((select jsonb_agg(jsonb_build_object('id', account_row.id,
        'provider', account_row.provider_key, 'name', account_row.display_name, 'status', account_row.status,
        'last_synced_at', sync_row.last_synced_at, 'last_attempt_at', sync_row.last_attempt_at,
        'last_error_code', sync_row.last_error_code, 'sync_requested_at', sync_row.sync_requested_at)
        order by account_row.provider_key, account_row.display_name)
      from public.connected_accounts account_row
      left join public.marketing_ad_syncs sync_row on sync_row.connected_account_id = account_row.id
      where account_row.organization_id = organization and account_row.deleted_at is null
        and account_row.provider_key in ('google_ads', 'meta_ads')
        and (platform_filter = 'ALL' or (platform_filter = 'GOOGLE_ADS' and account_row.provider_key = 'google_ads')
             or (platform_filter = 'META' and account_row.provider_key = 'meta_ads'))
        and account_row.status <> 'DISCONNECTED'), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_ad_campaigns_page(text, date, date, uuid) from public, anon;
grant execute on function public.get_ad_campaigns_page(text, date, date, uuid) to authenticated;

create or replace function public.get_ad_campaign_detail(target_campaign_id uuid, target_from date, target_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  campaign_row public.marketing_campaigns%rowtype;
  local_today date := (now() at time zone 'Asia/Kolkata')::date;
  range_from date := coalesce(target_from, local_today - 29);
  range_to date := coalesce(target_to, local_today);
begin
  select * into campaign_row from public.marketing_campaigns
  where id = target_campaign_id and organization_id = organization and deleted_at is null;
  if not found or (campaign_row.branch_id is not null
                   and not app_private.can_access_branch(organization, campaign_row.branch_id))
     or (campaign_row.branch_id is null and not app_private.has_organization_wide_scope(organization)) then
    raise exception using errcode = 'P0002', message = 'MARKETING_CAMPAIGN_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'id', campaign_row.id, 'name', campaign_row.name, 'platform', campaign_row.platform,
    'status', campaign_row.status, 'external_campaign_id', campaign_row.external_campaign_id,
    'budget', campaign_row.budget_amount, 'currency', campaign_row.currency_code,
    'days', coalesce((select jsonb_agg(jsonb_build_object('date', metric_row.metric_date, 'spend', metric_row.spend_amount,
        'impressions', metric_row.impressions, 'clicks', metric_row.clicks, 'provider_leads', metric_row.provider_leads,
        'conversions', metric_row.conversions, 'reach', metric_row.reach, 'source', metric_row.data_source)
        order by metric_row.metric_date desc)
      from public.marketing_campaign_daily_metrics metric_row
      where metric_row.campaign_id = campaign_row.id and metric_row.metric_date between range_from and range_to), '[]'::jsonb),
    'leads', coalesce((select jsonb_agg(jsonb_build_object('id', lead_row.id, 'customer_name', lead_row.customer_name,
        'created_at', lead_row.created_at, 'stage', lead_row.lifecycle_status, 'model', lead_row.interested_model,
        'branch', branch_row.name) order by lead_row.created_at desc)
      from (select * from public.leads lead_row
            where lead_row.organization_id = organization and lead_row.deleted_at is null
              and lead_row.campaign is not null
              and lower(btrim(lead_row.campaign)) in (lower(btrim(campaign_row.name)),
                                                     lower(btrim(coalesce(campaign_row.external_campaign_id, ''))))
              and lead_row.created_at >= (range_from::timestamp at time zone 'Asia/Kolkata')
              and lead_row.created_at < ((range_to + 1)::timestamp at time zone 'Asia/Kolkata')
              and app_private.can_access_record(organization, lead_row.branch_id, lead_row.team_id, lead_row.assigned_user_id)
            order by lead_row.created_at desc limit 50) lead_row
      left join public.branches branch_row on branch_row.id = lead_row.branch_id), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_ad_campaign_detail(uuid, date, date) from public, anon;
grant execute on function public.get_ad_campaign_detail(uuid, date, date) to authenticated;

-- ------------------------------------------------------------------ content calendar
create or replace function public.get_content_calendar(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  scope uuid[];
  settings_row public.marketing_settings%rowtype;
  range_start timestamptz;
  range_end timestamptz;
begin
  if target_from is null or target_to is null or target_to < target_from or target_to - target_from > 62 then
    raise exception using errcode = '22023', message = 'INVALID_CALENDAR_RANGE';
  end if;
  scope := app_private.marketing_branch_scope(organization, target_branch_id);
  select * into settings_row from public.marketing_settings where organization_id = organization;
  range_start := target_from::timestamp at time zone 'Asia/Kolkata';
  range_end := (target_to + 1)::timestamp at time zone 'Asia/Kolkata';
  return jsonb_build_object(
    'from', target_from, 'to', target_to,
    'is_lead', app_private.is_marketing_lead(organization),
    'viewer_id', auth.uid(),
    'show_festivals', coalesce(settings_row.show_festivals, true),
    'approvals_waiting', (select count(*) from public.marketing_approval_requests approval_row
      where approval_row.organization_id = organization and approval_row.status = 'PENDING'
        and (approval_row.branch_id = any(scope) or (approval_row.branch_id is null and array_position(scope, null::uuid) is not null))),
    'items', coalesce((select jsonb_agg(item order by item ->> 'at') from (
      -- Post groups (one post for several platforms).
      select jsonb_build_object('kind', 'POST', 'id', group_row.id, 'title', group_row.title,
        'at', coalesce(group_row.scheduled_for, group_row.created_at),
        'scheduled', group_row.scheduled_for is not null,
        'status', app_private.post_group_view_status(group_row.id),
        'platforms', (select coalesce(jsonb_agg(post_row.platform order by post_row.platform), '[]'::jsonb)
                      from public.social_posts post_row
                      where post_row.group_id = group_row.id and post_row.deleted_at is null
                        and post_row.status <> 'CANCELLED'),
        'created_by', group_row.created_by, 'created_by_name', profile_row.full_name,
        'branch', branch_row.name, 'version', group_row.version) as item
      from public.social_post_groups group_row
      left join public.profiles profile_row on profile_row.id = group_row.created_by
      left join public.branches branch_row on branch_row.id = group_row.branch_id
      where group_row.organization_id = organization and group_row.deleted_at is null
        and group_row.status <> 'CANCELLED'
        and coalesce(group_row.scheduled_for, group_row.created_at) >= range_start
        and coalesce(group_row.scheduled_for, group_row.created_at) < range_end
        and (group_row.branch_id = any(scope) or (group_row.branch_id is null and array_position(scope, null::uuid) is not null))
      union all
      -- Single posts written before post groups (or from the old dialogs).
      select jsonb_build_object('kind', 'SINGLE_POST', 'id', post_row.id, 'title', left(post_row.content, 80),
        'at', coalesce(post_row.published_at, post_row.scheduled_for, post_row.created_at),
        'scheduled', post_row.scheduled_for is not null, 'status', post_row.status,
        'platforms', jsonb_build_array(post_row.platform), 'created_by', post_row.created_by,
        'created_by_name', profile_row.full_name, 'branch', branch_row.name, 'version', post_row.version)
      from public.social_posts post_row
      left join public.profiles profile_row on profile_row.id = post_row.created_by
      left join public.branches branch_row on branch_row.id = post_row.branch_id
      where post_row.organization_id = organization and post_row.deleted_at is null and post_row.group_id is null
        and post_row.status <> 'CANCELLED'
        and coalesce(post_row.published_at, post_row.scheduled_for, post_row.created_at) >= range_start
        and coalesce(post_row.published_at, post_row.scheduled_for, post_row.created_at) < range_end
        and (post_row.branch_id = any(scope) or (post_row.branch_id is null and array_position(scope, null::uuid) is not null))
      union all
      select jsonb_build_object('kind', 'BULK', 'id', bulk_row.id, 'title', bulk_row.name,
        'at', coalesce(bulk_row.scheduled_for, bulk_row.created_at), 'scheduled', bulk_row.scheduled_for is not null,
        'status', bulk_row.status, 'channel', bulk_row.channel, 'recipients', bulk_row.recipient_count,
        'created_by', bulk_row.created_by, 'created_by_name', profile_row.full_name, 'branch', branch_row.name,
        'version', bulk_row.version)
      from public.bulk_campaigns bulk_row
      left join public.profiles profile_row on profile_row.id = bulk_row.created_by
      left join public.branches branch_row on branch_row.id = bulk_row.branch_id
      where bulk_row.organization_id = organization and bulk_row.deleted_at is null and bulk_row.status <> 'CANCELLED'
        and coalesce(bulk_row.scheduled_for, bulk_row.created_at) >= range_start
        and coalesce(bulk_row.scheduled_for, bulk_row.created_at) < range_end
        and (bulk_row.branch_id = any(scope) or (bulk_row.branch_id is null and array_position(scope, null::uuid) is not null))
      union all
      select jsonb_build_object('kind', 'DRIP', 'id', drip_row.id, 'title', drip_row.name,
        'at', coalesce(drip_row.starts_at, drip_row.activated_at), 'scheduled', true, 'status', drip_row.status,
        'channel', drip_row.default_channel, 'created_by', drip_row.created_by,
        'created_by_name', profile_row.full_name, 'branch', branch_row.name, 'version', drip_row.version)
      from public.marketing_drip_campaigns drip_row
      left join public.profiles profile_row on profile_row.id = drip_row.created_by
      left join public.branches branch_row on branch_row.id = drip_row.branch_id
      where drip_row.organization_id = organization and drip_row.deleted_at is null
        and coalesce(drip_row.starts_at, drip_row.activated_at) >= range_start
        and coalesce(drip_row.starts_at, drip_row.activated_at) < range_end
        and (drip_row.branch_id = any(scope) or (drip_row.branch_id is null and array_position(scope, null::uuid) is not null))
      union all
      select jsonb_build_object('kind', 'OCCASION', 'id', occasion_row.id, 'title', occasion_row.name,
        'at', (occasion_row.occasion_date::timestamp at time zone 'Asia/Kolkata'), 'date', occasion_row.occasion_date,
        'occasion_kind', occasion_row.kind, 'idea', occasion_row.idea,
        'own', occasion_row.organization_id is not null, 'branch', branch_row.name, 'version', occasion_row.version)
      from public.marketing_occasions occasion_row
      left join public.branches branch_row on branch_row.id = occasion_row.branch_id
      where occasion_row.deleted_at is null and occasion_row.occasion_date between target_from and target_to
        and ((occasion_row.organization_id is null and coalesce(settings_row.show_festivals, true))
             or (occasion_row.organization_id = organization
                 and (occasion_row.branch_id is null or occasion_row.branch_id = any(scope))))
    ) items), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_content_calendar(date, date, uuid) from public, anon;
grant execute on function public.get_content_calendar(date, date, uuid) to authenticated;

-- ------------------------------------------------------------------ one post group
create or replace function public.get_post_group_detail(target_group_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  group_row public.social_post_groups%rowtype;
  is_lead boolean;
begin
  select * into group_row from public.social_post_groups
  where id = target_group_id and organization_id = organization and deleted_at is null;
  if not found or (group_row.branch_id is not null and not app_private.can_access_branch(organization, group_row.branch_id))
     or (group_row.branch_id is null and not app_private.has_organization_wide_scope(organization)) then
    raise exception using errcode = 'P0002', message = 'POST_GROUP_NOT_FOUND';
  end if;
  is_lead := app_private.is_marketing_lead(organization);
  return jsonb_build_object(
    'id', group_row.id, 'version', group_row.version, 'title', group_row.title, 'branch_id', group_row.branch_id,
    'branch', (select name from public.branches where id = group_row.branch_id),
    'status', group_row.status, 'view_status', app_private.post_group_view_status(group_row.id),
    'scheduled_for', group_row.scheduled_for, 'asset_id', group_row.asset_id,
    'asset', (select jsonb_build_object('id', asset_row.id, 'name', asset_row.name, 'object_file_id', asset_row.object_file_id,
                'mime_type', file_row.mime_type)
              from public.marketing_assets asset_row
              left join public.object_files file_row on file_row.id = asset_row.object_file_id
              where asset_row.id = group_row.asset_id),
    'occasion', (select jsonb_build_object('id', id, 'name', name, 'date', occasion_date, 'idea', idea)
                 from public.marketing_occasions where id = group_row.occasion_id),
    'campaign_id', group_row.campaign_id,
    'created_by', group_row.created_by,
    'created_by_name', (select full_name from public.profiles where id = group_row.created_by),
    'created_at', group_row.created_at, 'submitted_at', group_row.submitted_at,
    'approved_by_name', (select full_name from public.profiles where id = group_row.approved_by),
    'approved_at', group_row.approved_at, 'rejection_reason', group_row.rejection_reason,
    'posts', coalesce((select jsonb_agg(jsonb_build_object('id', post_row.id, 'version', post_row.version,
        'platform', post_row.platform, 'content', post_row.content, 'status', post_row.status,
        'connected_account_id', post_row.connected_account_id,
        'account', (select display_name from public.connected_accounts where id = post_row.connected_account_id),
        'published_at', post_row.published_at, 'provider_post_id', post_row.provider_post_id,
        'safe_error_code', post_row.safe_error_code, 'metrics', post_row.metrics,
        'metrics_synced_at', post_row.metrics_synced_at) order by post_row.platform)
      from public.social_posts post_row
      where post_row.group_id = group_row.id and post_row.deleted_at is null), '[]'::jsonb),
    'approval', (select jsonb_build_object('id', approval_row.id, 'status', approval_row.status,
                  'requested_at', approval_row.requested_at, 'note', approval_row.note)
                 from public.marketing_approval_requests approval_row
                 where approval_row.kind = 'POST_GROUP' and approval_row.resource_id = group_row.id
                 order by approval_row.requested_at desc limit 1),
    'events', coalesce((select jsonb_agg(jsonb_build_object('event', event_row.event, 'note', event_row.note,
        'at', event_row.created_at, 'actor', profile_row.full_name, 'metadata', event_row.metadata)
        order by event_row.created_at desc)
      from public.marketing_events event_row
      left join public.profiles profile_row on profile_row.id = event_row.actor_id
      where event_row.post_group_id = group_row.id), '[]'::jsonb),
    'is_lead', is_lead,
    'viewer_id', auth.uid(),
    'can_edit', app_private.has_permission(organization, 'marketing.social.manage')
      and group_row.status in ('DRAFT', 'REJECTED', 'PENDING_APPROVAL', 'APPROVED')
      and (is_lead or group_row.created_by = auth.uid())
      and app_private.post_group_view_status(group_row.id) not in ('PUBLISHED', 'PARTLY_PUBLISHED', 'PUBLISHING'),
    'can_approve', is_lead and group_row.status = 'PENDING_APPROVAL'
  );
end;
$$;
revoke all on function public.get_post_group_detail(uuid) from public, anon;
grant execute on function public.get_post_group_detail(uuid) to authenticated;

-- ------------------------------------------------------------------ approvals queue
create or replace function public.get_marketing_approvals(target_status text default 'PENDING')
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  status_filter text := upper(btrim(coalesce(target_status, 'PENDING')));
  scope uuid[];
begin
  if status_filter not in ('PENDING', 'DECIDED', 'MINE', 'ALL') then
    raise exception using errcode = '22023', message = 'INVALID_APPROVAL_FILTER';
  end if;
  scope := app_private.marketing_branch_scope(organization, null);
  return jsonb_build_object(
    'is_lead', app_private.is_marketing_lead(organization),
    'rows', coalesce((select jsonb_agg(jsonb_build_object('id', approval_row.id, 'kind', approval_row.kind,
        'resource_id', approval_row.resource_id, 'title', approval_row.title, 'status', approval_row.status,
        'note', approval_row.note, 'requested_by', approval_row.requested_by,
        'requested_by_name', requester.full_name, 'requested_at', approval_row.requested_at,
        'decided_by_name', decider.full_name, 'decided_at', approval_row.decided_at,
        'decision_note', approval_row.decision_note, 'branch', branch_row.name,
        'scheduled_for', case approval_row.kind
          when 'POST_GROUP' then (select scheduled_for from public.social_post_groups where id = approval_row.resource_id)
          when 'BULK_CAMPAIGN' then (select scheduled_for from public.bulk_campaigns where id = approval_row.resource_id) end,
        'detail', case approval_row.kind
          when 'BULK_CAMPAIGN' then (select jsonb_build_object('channel', channel, 'recipients', recipient_count)
                                     from public.bulk_campaigns where id = approval_row.resource_id)
          when 'POST_GROUP' then (select jsonb_build_object('platforms', coalesce(jsonb_agg(platform order by platform), '[]'::jsonb))
                                  from public.social_posts where group_id = approval_row.resource_id and deleted_at is null) end)
        order by approval_row.requested_at desc)
      from (select * from public.marketing_approval_requests
            where organization_id = organization
              and (status_filter = 'ALL'
                   or (status_filter = 'PENDING' and status = 'PENDING')
                   or (status_filter = 'DECIDED' and status in ('APPROVED', 'REJECTED'))
                   or (status_filter = 'MINE' and requested_by = auth.uid()))
            order by requested_at desc limit 200) approval_row
      join public.profiles requester on requester.id = approval_row.requested_by
      left join public.profiles decider on decider.id = approval_row.decided_by
      left join public.branches branch_row on branch_row.id = approval_row.branch_id
      where approval_row.branch_id = any(scope) or (approval_row.branch_id is null and array_position(scope, null::uuid) is not null)), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_marketing_approvals(text) from public, anon;
grant execute on function public.get_marketing_approvals(text) to authenticated;

-- ------------------------------------------------------------------ performance
create or replace function public.get_marketing_performance(target_from date, target_to date, target_user_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  is_lead boolean := app_private.is_marketing_lead(organization);
  person uuid := coalesce(target_user_id, auth.uid());
  range_start timestamptz;
  range_end timestamptz;
begin
  if target_from is null or target_to is null or target_to < target_from or target_to - target_from > 400 then
    raise exception using errcode = '22023', message = 'INVALID_PERFORMANCE_RANGE';
  end if;
  if person <> auth.uid() and not is_lead then
    raise exception using errcode = '42501', message = 'MARKETING_LEAD_REQUIRED';
  end if;
  range_start := target_from::timestamp at time zone 'Asia/Kolkata';
  range_end := (target_to + 1)::timestamp at time zone 'Asia/Kolkata';
  return jsonb_build_object(
    'is_lead', is_lead, 'person_id', person,
    'person_name', (select full_name from public.profiles where id = person),
    'kpis', (select jsonb_build_object(
        'posts_published', count(*) filter (where post_row.status = 'PUBLISHED'),
        'engagement', coalesce(sum(coalesce((post_row.metrics ->> 'likes')::numeric, 0)
          + coalesce((post_row.metrics ->> 'comments')::numeric, 0)
          + coalesce((post_row.metrics ->> 'shares')::numeric, 0)) filter (where post_row.status = 'PUBLISHED'), 0),
        'views', coalesce(sum((post_row.metrics ->> 'views')::numeric) filter (where post_row.status = 'PUBLISHED'), 0))
      from public.social_posts post_row
      where post_row.organization_id = organization and post_row.created_by = person and post_row.deleted_at is null
        and coalesce(post_row.published_at, post_row.created_at) >= range_start
        and coalesce(post_row.published_at, post_row.created_at) < range_end)
      || (select jsonb_build_object(
        'post_groups', count(*),
        'first_time_approved', count(*) filter (where status = 'APPROVED' and not exists (
          select 1 from public.marketing_approval_requests approval_row
          where approval_row.resource_id = group_row.id and approval_row.status = 'REJECTED')),
        'rejected', count(*) filter (where status = 'REJECTED'))
      from public.social_post_groups group_row
      where group_row.organization_id = organization and group_row.created_by = person and group_row.deleted_at is null
        and group_row.created_at >= range_start and group_row.created_at < range_end)
      || (select jsonb_build_object('bulk_campaigns', count(*) filter (where status in ('QUEUED', 'RUNNING', 'COMPLETED')),
          'bulk_recipients', coalesce(sum(recipient_count) filter (where status in ('QUEUED', 'RUNNING', 'COMPLETED')), 0))
      from public.bulk_campaigns bulk_row
      where bulk_row.organization_id = organization and bulk_row.created_by = person and bulk_row.deleted_at is null
        and bulk_row.created_at >= range_start and bulk_row.created_at < range_end)
      || (select jsonb_build_object('ai_images', count(*))
      from public.ai_image_generations image_row
      where image_row.organization_id = organization and image_row.requested_by = person
        and image_row.created_at >= range_start and image_row.created_at < range_end)
      || (select jsonb_build_object('waiting_now', count(*))
      from public.marketing_approval_requests approval_row
      where approval_row.organization_id = organization and approval_row.requested_by = person
        and approval_row.status = 'PENDING')
      || (select jsonb_build_object('approvals_decided', count(*),
          'average_approval_hours', round((avg(extract(epoch from decided_at - requested_at)) / 3600)::numeric, 1))
      from public.marketing_approval_requests approval_row
      where approval_row.organization_id = organization and approval_row.decided_by = person
        and approval_row.decided_at >= range_start and approval_row.decided_at < range_end),
    'days', (select jsonb_agg(jsonb_build_object('date', day,
        'posts', (select count(*) from public.social_posts post_row where post_row.organization_id = organization
                  and post_row.created_by = person and post_row.status = 'PUBLISHED'
                  and (post_row.published_at at time zone 'Asia/Kolkata')::date = day),
        'campaigns', (select count(*) from public.bulk_campaigns bulk_row where bulk_row.organization_id = organization
                      and bulk_row.created_by = person and bulk_row.status in ('QUEUED', 'RUNNING', 'COMPLETED')
                      and (bulk_row.created_at at time zone 'Asia/Kolkata')::date = day)) order by day)
      from generate_series(target_from, target_to, interval '1 day') as series(day_ts),
      lateral (select day_ts::date as day) as d),
    'people', case when is_lead then coalesce((select jsonb_agg(jsonb_build_object('id', profile_row.id,
        'name', profile_row.full_name,
        'role', (select role_row.role_key from public.user_role_assignments assignment_row
                 join public.roles role_row on role_row.id = assignment_row.role_id
                 where assignment_row.user_id = profile_row.id and assignment_row.active
                   and role_row.role_key like 'digital_marketing_%' limit 1),
        'posts_published', (select count(*) from public.social_posts post_row where post_row.created_by = profile_row.id
          and post_row.status = 'PUBLISHED' and post_row.published_at >= range_start and post_row.published_at < range_end),
        'post_groups', (select count(*) from public.social_post_groups group_row where group_row.created_by = profile_row.id
          and group_row.deleted_at is null and group_row.created_at >= range_start and group_row.created_at < range_end),
        'rejected', (select count(*) from public.marketing_approval_requests approval_row
          where approval_row.requested_by = profile_row.id and approval_row.status = 'REJECTED'
            and approval_row.decided_at >= range_start and approval_row.decided_at < range_end),
        'waiting', (select count(*) from public.marketing_approval_requests approval_row
          where approval_row.requested_by = profile_row.id and approval_row.status = 'PENDING'),
        'bulk_campaigns', (select count(*) from public.bulk_campaigns bulk_row where bulk_row.created_by = profile_row.id
          and bulk_row.status in ('QUEUED', 'RUNNING', 'COMPLETED')
          and bulk_row.created_at >= range_start and bulk_row.created_at < range_end),
        'ai_images', (select count(*) from public.ai_image_generations image_row where image_row.requested_by = profile_row.id
          and image_row.created_at >= range_start and image_row.created_at < range_end))
        order by profile_row.full_name)
      from public.profiles profile_row
      where profile_row.id in (select app_private.marketing_desk_users(organization, null, false))), '[]'::jsonb)
      else '[]'::jsonb end
  );
end;
$$;
revoke all on function public.get_marketing_performance(date, date, uuid) from public, anon;
grant execute on function public.get_marketing_performance(date, date, uuid) to authenticated;

-- ------------------------------------------------------------------ settings and occasions
create or replace function public.get_marketing_settings()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  settings_row public.marketing_settings%rowtype;
begin
  perform app_private.ensure_marketing_defaults(organization);
  select * into settings_row from public.marketing_settings where organization_id = organization;
  return jsonb_build_object(
    'is_lead', app_private.is_marketing_lead(organization),
    'version', settings_row.version,
    'settings', jsonb_build_object('quiet_source_hours', settings_row.quiet_source_hours,
      'quiet_source_min_daily', settings_row.quiet_source_min_daily,
      'quiet_source_alerts', settings_row.quiet_source_alerts,
      'approval_reminder_hours', settings_row.approval_reminder_hours,
      'show_festivals', settings_row.show_festivals),
    'occasions', coalesce((select jsonb_agg(jsonb_build_object('id', occasion_row.id, 'version', occasion_row.version,
        'date', occasion_row.occasion_date, 'name', occasion_row.name, 'kind', occasion_row.kind,
        'idea', occasion_row.idea, 'branch_id', occasion_row.branch_id, 'branch', branch_row.name,
        'own', occasion_row.organization_id is not null) order by occasion_row.occasion_date)
      from public.marketing_occasions occasion_row
      left join public.branches branch_row on branch_row.id = occasion_row.branch_id
      where occasion_row.deleted_at is null
        and occasion_row.occasion_date >= (now() at time zone 'Asia/Kolkata')::date - 7
        and (occasion_row.organization_id is null or occasion_row.organization_id = organization)), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_marketing_settings() from public, anon;
grant execute on function public.get_marketing_settings() to authenticated;
