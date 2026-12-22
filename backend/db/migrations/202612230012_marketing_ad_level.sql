-- Ads, one level deeper (owner plan 2026-12-22): the ads inside each campaign with their picture,
-- status and daily numbers, a searchable server-paged campaign list, and a fuller campaign sheet.
-- Read-only copies of what Meta and Google report; both syncs write through apply_marketing_ads.

create table if not exists public.marketing_ads (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  campaign_id uuid not null,
  external_ad_id text not null check (char_length(external_ad_id) between 1 and 60),
  name text not null check (char_length(name) between 1 and 300),
  ad_type text,
  effective_status text not null default 'UNKNOWN',
  -- Meta signs and expires these links; each sync writes a fresh one.
  thumbnail_url text check (thumbnail_url is null or thumbnail_url ~ '^https://'),
  preview_url text check (preview_url is null or preview_url ~ '^https?://'),
  provider_created_at timestamptz,
  provider_updated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (organization_id, campaign_id) references public.marketing_campaigns (organization_id, id),
  unique (campaign_id, external_ad_id)
);
create table if not exists public.marketing_ad_daily_metrics (
  ad_id uuid not null references public.marketing_ads (id) on delete cascade,
  organization_id uuid not null references public.organizations (id),
  -- A day; the first of the month for a month folded into one row (older than 90 days).
  metric_date date not null,
  spend_amount numeric(14, 2) not null default 0,
  impressions bigint not null default 0,
  clicks bigint not null default 0,
  reach bigint,
  results numeric(14, 2) not null default 0,
  updated_at timestamptz not null default now(),
  primary key (ad_id, metric_date)
);
create index if not exists marketing_ads_org_idx on public.marketing_ads (organization_id);

-- Read only through get_ad_campaign_detail, which checks the campaign's branch.
alter table public.marketing_ads enable row level security;
alter table public.marketing_ad_daily_metrics enable row level security;
revoke all on public.marketing_ads, public.marketing_ad_daily_metrics from public, anon, authenticated;
grant all on public.marketing_ads, public.marketing_ad_daily_metrics to service_role;

create or replace function public.apply_marketing_ads(
  target_organization_id uuid, target_connection_id uuid, target_ads jsonb, target_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  ad_count integer := 0;
  day_count integer := 0;
  fold_before date := date_trunc('month', now() - interval '90 days')::date;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if jsonb_typeof(coalesce(target_ads, '[]'::jsonb)) <> 'array' or jsonb_array_length(coalesce(target_ads, '[]'::jsonb)) > 20000
    or jsonb_typeof(coalesce(target_rows, '[]'::jsonb)) <> 'array' or jsonb_array_length(coalesce(target_rows, '[]'::jsonb)) > 20000 then
    raise exception using errcode = '22023', message = 'INVALID_MARKETING_ADS';
  end if;
  perform 1 from public.connected_accounts
  where id = target_connection_id and organization_id = target_organization_id
    and provider_key in ('meta_ads', 'google_ads') and deleted_at is null
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'ADS_CONNECTION_NOT_FOUND';
  end if;

  insert into public.marketing_ads (organization_id, campaign_id, external_ad_id, name, ad_type, effective_status,
    thumbnail_url, preview_url, provider_created_at, provider_updated_at)
  select distinct on (campaign_row.id, item ->> 'id') target_organization_id, campaign_row.id, item ->> 'id',
    left(coalesce(nullif(btrim(item ->> 'name'), ''), 'Ad ' || (item ->> 'id')), 300),
    nullif(left(item ->> 'type', 60), ''),
    left(coalesce(nullif(upper(item ->> 'status'), ''), 'UNKNOWN'), 60),
    case when item ->> 'thumbnail_url' ~ '^https://' then item ->> 'thumbnail_url' end,
    case when item ->> 'preview_url' ~ '^https?://' then item ->> 'preview_url' end,
    nullif(item ->> 'created_time', '')::timestamptz, nullif(item ->> 'updated_time', '')::timestamptz
  from jsonb_array_elements(coalesce(target_ads, '[]'::jsonb)) item
  join public.marketing_campaigns campaign_row
    on campaign_row.organization_id = target_organization_id
   and campaign_row.connected_account_id = target_connection_id
   and campaign_row.external_campaign_id = item ->> 'campaign_id'
   and campaign_row.deleted_at is null
  where coalesce(item ->> 'id', '') ~ '^[0-9]{1,40}$'
  on conflict (campaign_id, external_ad_id) do update set name = excluded.name,
    ad_type = coalesce(excluded.ad_type, public.marketing_ads.ad_type),
    effective_status = excluded.effective_status, thumbnail_url = excluded.thumbnail_url,
    preview_url = coalesce(excluded.preview_url, public.marketing_ads.preview_url),
    provider_created_at = coalesce(excluded.provider_created_at, public.marketing_ads.provider_created_at),
    provider_updated_at = coalesce(excluded.provider_updated_at, public.marketing_ads.provider_updated_at),
    updated_at = now();
  get diagnostics ad_count = row_count;

  insert into public.marketing_ad_daily_metrics (ad_id, organization_id, metric_date, spend_amount, impressions,
    clicks, reach, results)
  select ad_row.id, target_organization_id, (item ->> 'date')::date,
    round(sum(greatest(coalesce((item ->> 'spend')::numeric, 0), 0)), 2),
    sum(greatest(coalesce((item ->> 'impressions')::bigint, 0), 0)),
    sum(greatest(coalesce((item ->> 'clicks')::bigint, 0), 0)),
    sum((item ->> 'reach')::bigint),
    round(sum(greatest(coalesce((item ->> 'results')::numeric, 0), 0)), 2)
  from jsonb_array_elements(coalesce(target_rows, '[]'::jsonb)) item
  join public.marketing_campaigns campaign_row
    on campaign_row.organization_id = target_organization_id
   and campaign_row.connected_account_id = target_connection_id
   and campaign_row.external_campaign_id = item ->> 'campaign_id'
   and campaign_row.deleted_at is null
  join public.marketing_ads ad_row on ad_row.campaign_id = campaign_row.id and ad_row.external_ad_id = item ->> 'ad_id'
  where coalesce(item ->> 'date', '') ~ '^\d{4}-\d{2}-\d{2}$'
  group by ad_row.id, (item ->> 'date')::date
  on conflict (ad_id, metric_date) do update set spend_amount = excluded.spend_amount,
    impressions = excluded.impressions, clicks = excluded.clicks, reach = excluded.reach,
    results = excluded.results, updated_at = now();
  get diagnostics day_count = row_count;

  -- Whole months older than 90 days become one row per ad; the campaign keeps its days.
  with old as (
    delete from public.marketing_ad_daily_metrics metric_row
    using public.marketing_ads ad_row, public.marketing_campaigns campaign_row
    where metric_row.ad_id = ad_row.id and campaign_row.id = ad_row.campaign_id
      and campaign_row.connected_account_id = target_connection_id
      and metric_row.organization_id = target_organization_id and metric_row.metric_date < fold_before
      and exists (select 1 from public.marketing_ad_daily_metrics day_row where day_row.ad_id = metric_row.ad_id
        and day_row.metric_date > date_trunc('month', metric_row.metric_date)::date
        and day_row.metric_date < (date_trunc('month', metric_row.metric_date) + interval '1 month')::date)
    returning metric_row.*
  )
  insert into public.marketing_ad_daily_metrics (ad_id, organization_id, metric_date, spend_amount, impressions,
    clicks, reach, results)
  select ad_id, organization_id, date_trunc('month', metric_date)::date, sum(spend_amount), sum(impressions),
    sum(clicks), sum(reach), sum(results)
  from old group by ad_id, organization_id, date_trunc('month', metric_date)::date;
  return jsonb_build_object('ads', ad_count, 'days', day_count);
end;
$$;

revoke all on function public.apply_marketing_ads(uuid, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.apply_marketing_ads(uuid, uuid, jsonb, jsonb) to service_role;

-- Google campaigns now carry their channel and daily budget, as Meta's already carry objective and budget.
do $patch$
declare
  definition text := pg_get_functiondef('public.apply_google_ads_metrics(uuid,uuid,jsonb,text)'::regprocedure);
begin
  if position('provider_details' in definition) = 0 then
    if position($a$  from jsonb_array_elements(target_rows) item
  where coalesce(item ->> 'campaign_id', '') ~ '^[0-9]{1,40}$'$a$ in definition) = 0
      or position($a$external_campaign_id, status, currency_code, created_by)$a$ in definition) = 0
      or position($a$    connection_row.created_by
  from google_rows google_row$a$ in definition) = 0
      or position($a$do update set name = excluded.name, status = excluded.status, updated_at = now();$a$ in definition) = 0 then
      raise exception 'apply_google_ads_metrics changed; patch it by hand';
    end if;
    definition := replace(definition, $a$::numeric, 0), 0), 2) as conversions
$a$, $a$::numeric, 0), 0), 2) as conversions,
    jsonb_strip_nulls(jsonb_build_object('objective', nullif(upper(item ->> 'channel_type'), ''),
      'effective_status', nullif(upper(item ->> 'status'), ''),
      'daily_budget', case when coalesce(item ->> 'budget_micros', '') ~ '^[1-9][0-9]*$'
        then round((item ->> 'budget_micros')::numeric / 1000000.0, 2) end)) as details
$a$);
    definition := replace(definition, $a$external_campaign_id, status, currency_code, created_by)$a$,
      $a$external_campaign_id, status, currency_code, created_by, provider_details)$a$);
    definition := replace(definition, $a$    connection_row.created_by
  from google_rows google_row$a$, $a$    connection_row.created_by, google_row.details
  from google_rows google_row$a$);
    definition := replace(definition, $a$do update set name = excluded.name, status = excluded.status, updated_at = now();$a$,
      $a$do update set name = excluded.name, status = excluded.status,
    provider_details = public.marketing_campaigns.provider_details || excluded.provider_details, updated_at = now();$a$);
    if position('as details' in definition) = 0 then
      raise exception 'apply_google_ads_metrics changed; patch it by hand';
    end if;
    execute definition;
  end if;
end
$patch$;

-- The page's totals: reach, results and how many campaigns there are; and Meta's own last read. Meta's
-- sync writes connected_accounts.last_sync_at, so the page said "Not read yet" for a read account.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_ad_campaigns_page(text,date,date,uuid)'::regprocedure);
begin
  if position('total_campaigns' in definition) = 0 then
    if position($a$      'active_campaigns', (select count(*) from rows where status = 'ACTIVE')),$a$ in definition) = 0
      or position($a$'last_synced_at', sync_row.last_synced_at,$a$ in definition) = 0
      or position($a$'last_error_code', sync_row.last_error_code,$a$ in definition) = 0 then
      raise exception 'get_ad_campaigns_page changed; patch it by hand';
    end if;
    definition := replace(definition, $a$      'active_campaigns', (select count(*) from rows where status = 'ACTIVE')),$a$,
      $a$      'active_campaigns', (select count(*) from rows where status = 'ACTIVE'),
      'total_campaigns', (select count(*) from rows),
      'reach', (select sum(reach) from rows),
      'results', (select sum(coalesce(provider_leads, conversions)) from rows),
      'cpm', (select round(sum(spend) * 1000 / nullif(sum(impressions), 0), 2) from rows),
      'cost_per_result', (select round(sum(spend) / nullif(sum(coalesce(provider_leads, conversions)), 0), 2)
                          from rows where spend is not null)),$a$);
    definition := replace(definition, $a$'last_synced_at', sync_row.last_synced_at,$a$,
      $a$'last_synced_at', case when account_row.provider_key = 'meta_ads'
          then coalesce(account_row.last_sync_at, sync_row.last_synced_at) else sync_row.last_synced_at end,$a$);
    definition := replace(definition, $a$'last_error_code', sync_row.last_error_code,$a$,
      $a$'last_error_code', case when account_row.provider_key = 'meta_ads'
          then account_row.last_error_code else sync_row.last_error_code end,$a$);
    execute definition;
  end if;
end
$patch$;

-- The campaign table: searched, filtered, sorted and paged by the database.
create or replace function public.get_ad_campaign_list(
  target_platform text, target_from date, target_to date, target_branch_id uuid default null,
  target_search text default null, target_activity text default 'AUTO', target_sort text default 'SPENT',
  target_page integer default 1, target_page_size integer default 25)
returns jsonb
language plpgsql
stable security definer
set search_path to ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  platform_filter text := upper(btrim(coalesce(target_platform, 'ALL')));
  activity text := upper(btrim(coalesce(target_activity, 'AUTO')));
  sort_key text := upper(btrim(coalesce(target_sort, 'SPENT')));
  search_text text := lower(btrim(coalesce(target_search, '')));
  local_today date := (now() at time zone 'Asia/Kolkata')::date;
  range_from date := coalesce(target_from, local_today - 29);
  range_to date := coalesce(target_to, local_today);
  page_number integer := greatest(coalesce(target_page, 1), 1);
  scope uuid[];
  result jsonb;
begin
  if platform_filter not in ('ALL', 'META', 'GOOGLE_ADS') or range_to < range_from or range_to - range_from > 400
    or activity not in ('AUTO', 'RUNNING', 'LAST_7', 'LAST_14', 'LAST_28', 'STOPPED', 'ANY')
    or sort_key not in ('SPENT', 'RESULTS', 'COST_PER_RESULT', 'LAST_ACTIVE')
    or char_length(search_text) > 100 or target_page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_AD_QUERY';
  end if;
  scope := app_private.marketing_branch_scope(organization, target_branch_id);
  with rows as materialized (
    select campaign_row.id, campaign_row.name, campaign_row.platform, campaign_row.status,
      campaign_row.provider_details ->> 'objective' as objective, branch_row.name as branch_name,
      stat_row.stat_spend as spend, stat_row.stat_impressions as impressions, stat_row.stat_clicks as clicks,
      coalesce(stat_row.stat_provider_leads, stat_row.stat_conversions) as results,
      stat_row.stat_leads as crm_leads, stat_row.stat_bookings as bookings,
      (select max(metric_row.metric_date) from public.marketing_campaign_daily_metrics metric_row
        where metric_row.organization_id = organization and metric_row.campaign_id = campaign_row.id
          and metric_row.spend_amount > 0) as last_active
    from public.marketing_campaigns campaign_row
    join app_private.marketing_campaign_figures(organization, scope, range_from, range_to) stat_row
      on stat_row.stat_campaign_id = campaign_row.id
    left join public.branches branch_row on branch_row.id = campaign_row.branch_id
    where campaign_row.platform in ('META', 'GOOGLE_ADS')
      and (platform_filter = 'ALL' or campaign_row.platform = platform_filter)
  ), chosen as (
    -- Running campaigns first; everything when none runs.
    select case when activity <> 'AUTO' then activity
                when exists (select 1 from rows where status = 'ACTIVE') then 'RUNNING' else 'ANY' end as activity
  ), filtered as materialized (
    select rows.*, round(rows.spend / nullif(rows.results, 0), 2) as cost_per_result
    from rows, chosen
    where (search_text = '' or strpos(lower(rows.name), search_text) > 0)
      and case chosen.activity when 'RUNNING' then rows.status = 'ACTIVE' when 'STOPPED' then rows.status <> 'ACTIVE'
               when 'LAST_7' then rows.last_active >= local_today - 6 when 'LAST_14' then rows.last_active >= local_today - 13
               when 'LAST_28' then rows.last_active >= local_today - 27 else true end
  ), ordered as (
    select filtered.*, row_number() over (order by
      case when sort_key = 'RESULTS' then results end desc nulls last,
      case when sort_key = 'COST_PER_RESULT' then cost_per_result end asc nulls last,
      case when sort_key = 'LAST_ACTIVE' then last_active end desc nulls last,
      spend desc nulls last, crm_leads desc, name, id) as position
    from filtered
  )
  select jsonb_build_object(
    'activity', (select chosen.activity from chosen),
    'total', (select count(*) from filtered), 'page', page_number, 'page_size', target_page_size,
    'records', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'platform', platform,
        'status', status, 'objective', objective, 'branch', branch_name, 'spend', spend, 'impressions', impressions,
        'clicks', clicks, 'ctr', round(clicks * 100.0 / nullif(impressions, 0), 2), 'results', results,
        'cost_per_result', cost_per_result, 'crm_leads', crm_leads, 'bookings', bookings,
        'last_active', last_active) order by position)
      from ordered where position > (page_number - 1) * target_page_size
        and position <= page_number * target_page_size), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_ad_campaign_list(text, date, date, uuid, text, text, text, integer, integer) from public, anon;
grant execute on function public.get_ad_campaign_list(text, date, date, uuid, text, text, text, integer, integer)
  to authenticated, service_role;

-- The sheet: header facts, the ads inside with their own numbers, and the figures of the period. A
-- desk limited to some showrooms could see a dealership-wide campaign in the list but not open it.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_ad_campaign_detail(uuid,date,date)'::regprocedure);
begin
  if position('marketing_ads' in definition) = 0 then
    if position($a$and not app_private.has_organization_wide_scope(organization)) then$a$ in definition) = 0
      or position($a$'currency', campaign_row.currency_code,$a$ in definition) = 0 then
      raise exception 'get_ad_campaign_detail changed; patch it by hand';
    end if;
    definition := replace(definition, $a$and not app_private.has_organization_wide_scope(organization)) then$a$,
      $a$and not (app_private.has_organization_wide_scope(organization)
         or app_private.is_marketing_desk(organization))) then$a$);
    definition := replace(definition, $a$'currency', campaign_row.currency_code,$a$, $a$'currency', campaign_row.currency_code,
    'objective', campaign_row.provider_details ->> 'objective',
    'effective_status', campaign_row.provider_details ->> 'effective_status',
    'launched_at', coalesce(campaign_row.provider_details ->> 'start_time', campaign_row.provider_details ->> 'created_time'),
    'daily_budget', (campaign_row.provider_details ->> 'daily_budget')::numeric,
    'lifetime_budget', (campaign_row.provider_details ->> 'lifetime_budget')::numeric,
    'figures', (select jsonb_build_object('spend', stat_spend, 'impressions', stat_impressions, 'clicks', stat_clicks,
        'reach', stat_reach, 'results', coalesce(stat_provider_leads, stat_conversions), 'crm_leads', stat_leads,
        'qualified', stat_qualified, 'bookings', stat_bookings)
      from app_private.marketing_campaign_figures(organization, app_private.marketing_branch_scope(organization, null),
        range_from, range_to) where stat_campaign_id = campaign_row.id),
    'ads', coalesce((select jsonb_agg(jsonb_build_object('id', ad_row.id, 'name', ad_row.name, 'type', ad_row.ad_type,
        'status', ad_row.effective_status, 'thumbnail_url', ad_row.thumbnail_url, 'preview_url', ad_row.preview_url,
        'created_at', ad_row.provider_created_at, 'updated_at', ad_row.provider_updated_at,
        'spend', totals.spend, 'results', totals.results, 'impressions', totals.impressions, 'clicks', totals.clicks)
        order by ad_row.provider_created_at desc nulls last, totals.spend desc nulls last, ad_row.id)
      from (select * from public.marketing_ads newest where newest.campaign_id = campaign_row.id
            order by newest.provider_created_at desc nulls last, newest.id limit 100) ad_row
      left join lateral (select sum(metric_row.spend_amount) as spend, sum(metric_row.results) as results,
          sum(metric_row.impressions) as impressions, sum(metric_row.clicks) as clicks
        from public.marketing_ad_daily_metrics metric_row
        where metric_row.ad_id = ad_row.id and metric_row.metric_date between range_from and range_to) totals on true),
      '[]'::jsonb),
    'ads_total', (select count(*) from public.marketing_ads where campaign_id = campaign_row.id),$a$);
    execute definition;
  end if;
end
$patch$;
