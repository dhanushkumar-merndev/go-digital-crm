-- Ads page and the Google Ads read (owner review 2026-12-21):
-- * a failed read is tried again as soon as the connection changes (picking the ad account after
--   signing in), not 24 hours later; a claimed run blocks another for 5 minutes, not 20;
-- * the Ads page lists only finished connections, newest working ones first, with the ad
--   account ids each one reads.
-- Both bodies are the deployed ones from pg_get_functiondef, patched.

CREATE OR REPLACE FUNCTION public.claim_due_google_ad_accounts(target_limit integer DEFAULT 10)
 RETURNS TABLE(connection_id uuid, organization_id uuid, claimed_at timestamp with time zone, customer_ids text[], login_customer_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
#variable_conflict use_column
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  return query
  with due as (
    select connection_row.id, connection_row.organization_id
    from public.connected_accounts connection_row
    join public.organizations organization_row on organization_row.id = connection_row.organization_id
    left join public.marketing_ad_syncs sync_row on sync_row.connected_account_id = connection_row.id
    where connection_row.provider_key = 'google_ads'
      and connection_row.status = 'CONNECTED'
      and connection_row.deleted_at is null
      and organization_row.status in ('ACTIVE', 'SUPPORT_MAINTENANCE')
      -- Once a day, soon after someone asks, or after a change; a claimed run has 5 minutes before another.
      and (sync_row.last_attempt_at is null
           or sync_row.last_attempt_at < now() - interval '24 hours'
           or (sync_row.sync_requested_at is not null and sync_row.sync_requested_at > sync_row.last_attempt_at)
           -- A failed read is retried once the connection changes, e.g. its ad account is picked.
           or (sync_row.last_error_code is not null and connection_row.updated_at > sync_row.last_attempt_at))
      and (sync_row.last_attempt_at is null or sync_row.last_attempt_at < now() - interval '5 minutes')
    order by sync_row.last_attempt_at nulls first, connection_row.id
    limit least(greatest(coalesce(target_limit, 10), 1), 50)
    for update of connection_row skip locked
  )
  insert into public.marketing_ad_syncs as sync_row (connected_account_id, organization_id, provider, last_attempt_at)
  select due.id, due.organization_id, 'GOOGLE_ADS', now() from due
  on conflict (connected_account_id) do update set last_attempt_at = now(), updated_at = now()
  returning sync_row.connected_account_id, sync_row.organization_id, now(),
    (select coalesce(nullif(array(
        select distinct regexp_replace(asset ->> 'id', '[^0-9]', '', 'g')
        from jsonb_array_elements(coalesce(account_row.connection_config -> 'selected_assets', '[]'::jsonb)) asset
        where asset ->> 'type' = 'GOOGLE_ADS_CUSTOMER' and coalesce(asset ->> 'id', '') ~ '[0-9]'), '{}'),
      case when regexp_replace(coalesce(account_row.external_account_id, ''), '[^0-9]', '', 'g') ~ '^[0-9]{6,12}$'
           then array[regexp_replace(account_row.external_account_id, '[^0-9]', '', 'g')] else '{}'::text[] end)
     from public.connected_accounts account_row where account_row.id = sync_row.connected_account_id),
    (select nullif(regexp_replace(coalesce(account_row.connection_config ->> 'login_customer_id', ''), '[^0-9]', '', 'g'), '')
     from public.connected_accounts account_row where account_row.id = sync_row.connected_account_id);
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_ad_campaigns_page(target_platform text, target_from date, target_to date, target_branch_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
        'last_error_code', sync_row.last_error_code, 'sync_requested_at', sync_row.sync_requested_at,
        'account_ids', coalesce((select jsonb_agg(distinct asset ->> 'id')
          from jsonb_array_elements(coalesce(account_row.connection_config -> 'selected_assets', '[]'::jsonb)) asset
          where asset ->> 'type' = 'GOOGLE_ADS_CUSTOMER' and coalesce(asset ->> 'id', '') <> ''),
          case when nullif(account_row.external_account_id, '') is not null
               then jsonb_build_array(account_row.external_account_id) end, '[]'::jsonb))
        order by (account_row.status = 'CONNECTED') desc, sync_row.last_synced_at desc nulls last,
          account_row.created_at desc)
      from public.connected_accounts account_row
      left join public.marketing_ad_syncs sync_row on sync_row.connected_account_id = account_row.id
      where account_row.organization_id = organization and account_row.deleted_at is null
        and account_row.provider_key in ('google_ads', 'meta_ads')
        and (platform_filter = 'ALL' or (platform_filter = 'GOOGLE_ADS' and account_row.provider_key = 'google_ads')
             or (platform_filter = 'META' and account_row.provider_key = 'meta_ads'))
        -- A sign-in that never finished, or failed at Google/Meta, is not an account to read.
        and account_row.status not in ('DISCONNECTED', 'AUTHORIZING', 'PENDING')
        and not (account_row.status = 'ERROR' and coalesce(account_row.last_error_code, '') like 'OAUTH_%')), '[]'::jsonb)
  ) into result;
  return result;
end;
$function$;
