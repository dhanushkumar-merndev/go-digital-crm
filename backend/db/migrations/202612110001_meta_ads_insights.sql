-- Meta ad account KPIs. A dealership connects a Meta ad account (provider_key 'meta_ads');
-- crm-worker pulls each campaign's daily spend, impressions, clicks and Meta-reported leads
-- every 3 hours into marketing_campaigns / marketing_campaign_daily_metrics (PROVIDER_SYNC),
-- where the Digital Marketing pages already join them with the CRM's own leads and bookings.
-- get_ad_performance gives GM, Sales Manager and Business Owner the same numbers read-only,
-- limited to the campaigns their branch scope can see.

alter table public.marketing_campaign_daily_metrics
  add column if not exists provider_leads bigint check (provider_leads is null or provider_leads >= 0),
  add column if not exists link_clicks bigint check (link_clicks is null or link_clicks >= 0),
  add column if not exists reach bigint check (reach is null or reach >= 0);

-- What Meta says about the campaign itself: objective, delivery status, launch time and budget
-- (already converted from Meta's minor units). Display only; never edited in the CRM.
alter table public.marketing_campaigns
  add column if not exists provider_details jsonb not null default '{}'::jsonb;

-- ------------------------------------------------------------------ save the connection
create or replace function public.save_meta_ads_integration_connection(
  target_organization_id uuid,
  target_actor_id uuid,
  target_connection_id uuid,
  target_display_name text,
  target_scope_mode text,
  target_branch_ids uuid[],
  target_encrypted_payload bytea,
  target_tested_at timestamptz,
  target_ad_account_id text,
  target_account_name text,
  target_currency text,
  target_timezone text,
  target_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  connection_id uuid := coalesce(target_connection_id, gen_random_uuid());
  config jsonb;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if not exists (select 1 from public.profiles where id = target_actor_id
    and organization_id = target_organization_id and active and deleted_at is null) then
    raise exception using errcode = '42501', message = 'INTEGRATION_ACTOR_DENIED';
  end if;
  if target_request_id is null or target_encrypted_payload is null
    or coalesce(target_ad_account_id, '') !~ '^[0-9]{5,32}$'
    or char_length(btrim(coalesce(target_display_name, ''))) not between 2 and 120
    or target_scope_mode is null or target_scope_mode not in ('ONE_BRANCH','SELECTED_BRANCHES','ALL_BRANCHES')
    or target_branch_ids is null
    or (target_scope_mode = 'ONE_BRANCH' and cardinality(target_branch_ids) <> 1)
    or (target_scope_mode = 'SELECTED_BRANCHES' and cardinality(target_branch_ids) not between 1 and 100)
    or (target_scope_mode = 'ALL_BRANCHES' and cardinality(target_branch_ids) <> 0)
    or cardinality(target_branch_ids) <> (select count(distinct branch_id) from unnest(target_branch_ids) branch_id)
    or exists (select 1 from unnest(target_branch_ids) branch_id where not exists (
      select 1 from public.branches where id = branch_id and organization_id = target_organization_id
        and active and deleted_at is null))
  then
    raise exception using errcode = '22023', message = 'INVALID_META_ADS_CONNECTION';
  end if;
  if exists (select 1 from public.connected_accounts
    where organization_id = target_organization_id and provider_key = 'meta_ads'
      and external_account_id = 'act_' || target_ad_account_id and deleted_at is null
      and id <> connection_id) then
    raise exception using errcode = '23505', message = 'META_AD_ACCOUNT_ALREADY_CONNECTED';
  end if;
  config := jsonb_build_object(
    'connection_type', 'META_ADS', 'capabilities', jsonb_build_array('AD_INSIGHTS'),
    'ad_account_id', target_ad_account_id,
    'account_name', nullif(left(btrim(coalesce(target_account_name, '')), 200), ''),
    'currency', case when coalesce(target_currency, '') ~ '^[A-Z]{3}$' then target_currency else 'INR' end,
    'timezone', nullif(left(btrim(coalesce(target_timezone, '')), 64), ''));
  if target_connection_id is not null then
    perform 1 from public.connected_accounts where id = connection_id
      and organization_id = target_organization_id and provider_key = 'meta_ads' and deleted_at is null
      for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'META_ADS_CONNECTION_NOT_FOUND';
    end if;
    update public.connected_accounts set display_name = btrim(target_display_name),
      scope_mode = target_scope_mode::public.branch_scope_mode, status = 'CONNECTED',
      external_account_id = 'act_' || target_ad_account_id,
      last_tested_at = target_tested_at, last_error_code = null,
      -- Sync again soon after a change.
      last_sync_at = null, connection_config = config
    where id = connection_id and organization_id = target_organization_id;
  else
    insert into public.connected_accounts(id, organization_id, provider_key, display_name,
      scope_mode, status, auth_type, external_account_id, created_by, last_tested_at, connection_config)
    values (connection_id, target_organization_id, 'meta_ads', btrim(target_display_name),
      target_scope_mode::public.branch_scope_mode, 'CONNECTED', 'API_KEY', 'act_' || target_ad_account_id,
      target_actor_id, target_tested_at, config);
  end if;
  insert into public.integration_credentials(organization_id, connected_account_id, encrypted_payload,
    key_version, cipher_version, replaced_by)
  values (target_organization_id, connection_id, target_encrypted_payload, 1, 'AES-256-GCM-v1', target_actor_id)
  on conflict(connected_account_id) do update set encrypted_payload = excluded.encrypted_payload,
    key_version = excluded.key_version, cipher_version = excluded.cipher_version, replaced_by = excluded.replaced_by;
  update public.integration_branch_mappings set deleted_at = now()
    where connected_account_id = connection_id and deleted_at is null;
  insert into public.integration_branch_mappings(organization_id, connected_account_id, branch_id,
    external_resource_type, external_resource_id)
  select target_organization_id, connection_id, branch_id, 'CONNECTION_SCOPE', connection_id::text
  from unnest(target_branch_ids) branch_id
  on conflict(connected_account_id, branch_id, external_resource_type, external_resource_id)
  do update set deleted_at = null;
  insert into public.audit_logs(organization_id, actor_id, action, resource_type, resource_id, request_id, metadata)
  values (target_organization_id, target_actor_id,
    case when target_connection_id is null then 'integration.connected' else 'integration.reconnected' end,
    'connected_account', connection_id::text, target_request_id,
    jsonb_build_object('provider_key', 'meta_ads', 'scope_mode', target_scope_mode,
      'ad_account_id', target_ad_account_id, 'credential_replaced', true,
      'account_verified', target_tested_at is not null));
  return jsonb_build_object('connection_id', connection_id, 'provider_key', 'meta_ads',
    'status', 'CONNECTED', 'tested_at', target_tested_at, 'account_name', config->>'account_name');
end;
$function$;

revoke all on function public.save_meta_ads_integration_connection(uuid, uuid, uuid, text, text, uuid[], bytea, timestamptz, text, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.save_meta_ads_integration_connection(uuid, uuid, uuid, text, text, uuid[], bytea, timestamptz, text, text, text, text, uuid) to service_role;

-- ------------------------------------------------------------------ claim accounts due for a sync
create or replace function public.claim_due_meta_ad_accounts(target_limit integer default 10)
returns table(connection_id uuid, organization_id uuid, claimed_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
#variable_conflict use_column
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  return query
  with due as (
    select connection_row.id
    from public.connected_accounts connection_row
    join public.organizations organization_row on organization_row.id = connection_row.organization_id
    where connection_row.provider_key = 'meta_ads'
      and connection_row.status = 'CONNECTED'
      and connection_row.deleted_at is null
      and organization_row.status in ('ACTIVE', 'SUPPORT_MAINTENANCE')
      and (connection_row.last_sync_at is null or connection_row.last_sync_at < now() - interval '3 hours')
      -- A claimed run has 20 minutes before another may start.
      and coalesce((connection_row.connection_config->>'sync_claimed_at')::timestamptz, 'epoch')
        < now() - interval '20 minutes'
    order by connection_row.last_sync_at nulls first, connection_row.id
    limit least(greatest(coalesce(target_limit, 10), 1), 50)
    for update of connection_row skip locked
  )
  update public.connected_accounts connection_row set
    connection_config = connection_row.connection_config
      || jsonb_build_object('sync_claimed_at', now())
  from due
  where connection_row.id = due.id
  returning connection_row.id, connection_row.organization_id, now();
end;
$function$;

revoke all on function public.claim_due_meta_ad_accounts(integer) from public, anon, authenticated;
grant execute on function public.claim_due_meta_ad_accounts(integer) to service_role;

-- ------------------------------------------------------------------ write a sync's rows
-- target_rows: [{campaign_id, campaign_name, date (YYYY-MM-DD), spend, impressions, clicks,
-- link_clicks, reach, leads}], one row per campaign per day. target_campaigns: [{id, name,
-- objective, effective_status, created_time, start_time, stop_time, daily_budget,
-- lifetime_budget}] in whole currency units. target_account: {name, currency, timezone,
-- account_status, amount_spent, balance, spend_cap, is_prepay_account, funding_display,
-- reach_30d} in whole currency units. Provider numbers replace a manual entry for the same day:
-- Meta is the source of truth for spend.
drop function if exists public.apply_meta_ad_insights(uuid, uuid, jsonb);
create or replace function public.apply_meta_ad_insights(
  target_organization_id uuid,
  target_connection_id uuid,
  target_rows jsonb,
  target_campaigns jsonb,
  target_account jsonb
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  connection_row public.connected_accounts%rowtype;
  single_branch uuid;
  campaign_count integer := 0;
  day_count integer := 0;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if jsonb_typeof(target_rows) <> 'array' or jsonb_array_length(target_rows) > 20000
    or jsonb_typeof(coalesce(target_campaigns, '[]'::jsonb)) <> 'array'
    or jsonb_typeof(coalesce(target_account, '{}'::jsonb)) <> 'object' then
    raise exception using errcode = '22023', message = 'INVALID_META_AD_INSIGHTS';
  end if;
  select * into connection_row from public.connected_accounts
  where id = target_connection_id and organization_id = target_organization_id
    and provider_key = 'meta_ads' and deleted_at is null
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'META_ADS_CONNECTION_NOT_FOUND';
  end if;
  -- A connection for one branch puts its campaigns on that branch; otherwise they are
  -- organization-wide and every branch-scoped reader sees them through their own leads.
  if connection_row.scope_mode = 'ONE_BRANCH' then
    select branch_id into single_branch from public.integration_branch_mappings
    where connected_account_id = connection_row.id and external_resource_type = 'CONNECTION_SCOPE'
      and deleted_at is null limit 1;
  end if;

  drop table if exists pg_temp.meta_rows;
  drop table if exists pg_temp.meta_campaigns;
  create temp table meta_rows on commit drop as
  select btrim(item->>'campaign_id') as campaign_id,
    left(btrim(coalesce(nullif(item->>'campaign_name', ''), 'Meta campaign ' || (item->>'campaign_id'))), 180) as campaign_name,
    (item->>'date')::date as metric_date,
    greatest(coalesce((item->>'spend')::numeric, 0), 0) as spend,
    greatest(coalesce((item->>'impressions')::bigint, 0), 0) as impressions,
    greatest(coalesce((item->>'clicks')::bigint, 0), 0) as clicks,
    greatest(coalesce((item->>'link_clicks')::bigint, 0), 0) as link_clicks,
    greatest(coalesce((item->>'reach')::bigint, 0), 0) as reach,
    greatest(coalesce((item->>'leads')::bigint, 0), 0) as leads
  from jsonb_array_elements(target_rows) item
  where coalesce(item->>'campaign_id', '') ~ '^[0-9]{3,40}$'
    and coalesce(item->>'date', '') ~ '^\d{4}-\d{2}-\d{2}$';

  create temp table meta_campaigns on commit drop as
  select btrim(item->>'id') as campaign_id,
    left(btrim(coalesce(item->>'name', '')), 180) as campaign_name,
    upper(coalesce(item->>'effective_status', item->>'status', '')) as effective_status,
    jsonb_strip_nulls(jsonb_build_object(
      'objective', nullif(item->>'objective', ''),
      'effective_status', nullif(upper(coalesce(item->>'effective_status', item->>'status', '')), ''),
      'created_time', nullif(item->>'created_time', ''),
      'start_time', nullif(item->>'start_time', ''),
      'stop_time', nullif(item->>'stop_time', ''),
      'daily_budget', case when coalesce(item->>'daily_budget', '') ~ '^[0-9]+(\.[0-9]+)?$' then (item->>'daily_budget')::numeric end,
      'lifetime_budget', case when coalesce(item->>'lifetime_budget', '') ~ '^[0-9]+(\.[0-9]+)?$' then (item->>'lifetime_budget')::numeric end)) as details
  from jsonb_array_elements(coalesce(target_campaigns, '[]'::jsonb)) item
  where coalesce(item->>'id', '') ~ '^[0-9]{3,40}$';

  insert into public.marketing_campaigns (organization_id, branch_id, connected_account_id, name,
    platform, canonical_source, external_campaign_id, status, currency_code, created_by,
    provider_details, starts_on, ends_on)
  select target_organization_id, single_branch, connection_row.id,
    case when char_length(source.campaign_name) >= 2 then source.campaign_name else 'Meta campaign ' || source.campaign_id end,
    'META', 'Facebook', source.campaign_id,
    case
      when source.effective_status in ('PAUSED', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED') then 'PAUSED'
      when source.effective_status in ('ARCHIVED', 'DELETED') then 'ARCHIVED'
      else 'ACTIVE'
    end,
    coalesce(nullif(connection_row.connection_config->>'currency', ''), 'INR'), connection_row.created_by,
    coalesce(source.details, '{}'::jsonb),
    case when coalesce(source.details->>'start_time', '') <> '' then (source.details->>'start_time')::timestamptz::date end,
    case when coalesce(source.details->>'stop_time', '') <> ''
      and (source.details->>'stop_time')::timestamptz::date >= coalesce((source.details->>'start_time')::timestamptz::date, '-infinity'::date)
      then (source.details->>'stop_time')::timestamptz::date end
  from (
    select coalesce(campaign_row.campaign_id, metric_row.campaign_id) as campaign_id,
      coalesce(nullif(campaign_row.campaign_name, ''), metric_row.campaign_name) as campaign_name,
      coalesce(campaign_row.effective_status, '') as effective_status,
      campaign_row.details
    from meta_campaigns campaign_row
    full join (select distinct on (campaign_id) campaign_id, campaign_name from meta_rows
               order by campaign_id, metric_date desc) metric_row
      on metric_row.campaign_id = campaign_row.campaign_id
  ) source
  on conflict (organization_id, connected_account_id, external_campaign_id)
    where connected_account_id is not null and external_campaign_id is not null and deleted_at is null
  do update set name = excluded.name, status = excluded.status,
    provider_details = case when excluded.provider_details = '{}'::jsonb
      then public.marketing_campaigns.provider_details else excluded.provider_details end,
    starts_on = coalesce(excluded.starts_on, public.marketing_campaigns.starts_on),
    ends_on = coalesce(excluded.ends_on, public.marketing_campaigns.ends_on),
    updated_at = now();
  get diagnostics campaign_count = row_count;

  insert into public.marketing_campaign_daily_metrics (organization_id, campaign_id, metric_date,
    spend_amount, impressions, clicks, link_clicks, reach, provider_leads, data_source, recorded_by)
  select target_organization_id, campaign_row.id, meta_row.metric_date, meta_row.spend,
    meta_row.impressions, least(meta_row.clicks, meta_row.impressions), meta_row.link_clicks,
    meta_row.reach, meta_row.leads, 'PROVIDER_SYNC', null
  from meta_rows meta_row
  join public.marketing_campaigns campaign_row
    on campaign_row.organization_id = target_organization_id
    and campaign_row.connected_account_id = connection_row.id
    and campaign_row.external_campaign_id = meta_row.campaign_id
    and campaign_row.deleted_at is null
  on conflict (organization_id, campaign_id, metric_date) do update set
    spend_amount = excluded.spend_amount, impressions = excluded.impressions,
    clicks = excluded.clicks, link_clicks = excluded.link_clicks, reach = excluded.reach,
    provider_leads = excluded.provider_leads,
    data_source = 'PROVIDER_SYNC', recorded_by = null, updated_at = now();
  get diagnostics day_count = row_count;

  update public.connected_accounts set last_sync_at = now(), last_error_code = null,
    connection_config = (connection_config - 'sync_claimed_at')
      || jsonb_build_object('last_sync_rows', day_count, 'last_sync_campaigns', campaign_count)
      || case when coalesce(target_account, '{}'::jsonb) = '{}'::jsonb then '{}'::jsonb
         else jsonb_build_object('account', jsonb_strip_nulls(jsonb_build_object(
           'name', left(target_account->>'name', 200),
           'currency', case when coalesce(target_account->>'currency', '') ~ '^[A-Z]{3}$' then target_account->>'currency' end,
           'timezone', left(target_account->>'timezone', 64),
           'account_status', case when coalesce(target_account->>'account_status', '') ~ '^[0-9]{1,4}$' then (target_account->>'account_status')::int end,
           'amount_spent', case when coalesce(target_account->>'amount_spent', '') ~ '^-?[0-9]+(\.[0-9]+)?$' then (target_account->>'amount_spent')::numeric end,
           'balance', case when coalesce(target_account->>'balance', '') ~ '^-?[0-9]+(\.[0-9]+)?$' then (target_account->>'balance')::numeric end,
           'spend_cap', case when coalesce(target_account->>'spend_cap', '') ~ '^[0-9]+(\.[0-9]+)?$' then (target_account->>'spend_cap')::numeric end,
           'is_prepay_account', case when jsonb_typeof(target_account->'is_prepay_account') = 'boolean' then target_account->'is_prepay_account' end,
           'funding_display', left(target_account->>'funding_display', 200),
           'reach_30d', case when coalesce(target_account->>'reach_30d', '') ~ '^[0-9]+$' then (target_account->>'reach_30d')::bigint end,
           'synced_at', now())))
         end
  where id = connection_row.id;

  return jsonb_build_object('campaigns', campaign_count, 'days', day_count);
end;
$function$;

revoke all on function public.apply_meta_ad_insights(uuid, uuid, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.apply_meta_ad_insights(uuid, uuid, jsonb, jsonb, jsonb) to service_role;

-- ------------------------------------------------------------------ record a failed sync
create or replace function public.record_meta_ads_sync_failure(
  target_organization_id uuid,
  target_connection_id uuid,
  target_error_code text,
  target_stop boolean
)
returns void
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  update public.connected_accounts set
    last_error_code = left(coalesce(nullif(btrim(target_error_code), ''), 'META_ADS_SYNC_FAILED'), 80),
    -- A refused token or permission waits for the admin; anything else retries next pass.
    status = case when target_stop then 'ERROR' else status end,
    connection_config = connection_config - 'sync_claimed_at'
  where id = target_connection_id and organization_id = target_organization_id
    and provider_key = 'meta_ads';
end;
$function$;

revoke all on function public.record_meta_ads_sync_failure(uuid, uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.record_meta_ads_sync_failure(uuid, uuid, text, boolean) to service_role;

-- ------------------------------------------------------------------ read-only summary
-- For GM, Sales Manager and Business Owner (report.view) and Digital Marketing
-- (marketing.view): ad spend and results in the period for the campaigns the caller's branch
-- scope can see, with the CRM's own leads and bookings from those campaigns.
create or replace function public.get_ad_performance(
  target_from date default null,
  target_to date default null,
  target_timezone text default 'Asia/Kolkata'
)
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $function$
declare
  org uuid := app_private.current_tenant_organization();
  period_from date := coalesce(target_from, (now() at time zone coalesce(target_timezone, 'Asia/Kolkata'))::date - 29);
  period_to date := coalesce(target_to, (now() at time zone coalesce(target_timezone, 'Asia/Kolkata'))::date);
  result jsonb;
begin
  if auth.uid() is null or org is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if not (app_private.has_permission(org, 'report.view') or app_private.has_permission(org, 'marketing.view')) then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  if period_to < period_from or period_to - period_from > 366 then
    raise exception using errcode = '22023', message = 'INVALID_PERIOD';
  end if;

  with stats as (
    select stat.*, campaign_row.name, campaign_row.platform, campaign_row.currency_code,
      campaign_row.status, campaign_row.provider_details,
      extra.provider_leads, extra.link_clicks, extra.last_active
    from app_private.marketing_campaign_stats(org, period_from, period_to, coalesce(target_timezone, 'Asia/Kolkata')) stat
    join public.marketing_campaigns campaign_row on campaign_row.id = stat.stat_campaign_id
    cross join lateral (
      select sum(metric_row.provider_leads) as provider_leads,
        sum(metric_row.link_clicks) as link_clicks,
        max(metric_row.metric_date) filter (where metric_row.spend_amount > 0) as last_active
      from public.marketing_campaign_daily_metrics metric_row
      where metric_row.campaign_id = stat.stat_campaign_id
        and metric_row.metric_date between period_from and period_to) extra
    where stat.stat_spend is not null and stat.stat_spend > 0
  ), accounts as (
    -- Funds per connected ad account the caller's scope covers.
    select account_row.id, account_row.display_name, account_row.status, account_row.last_sync_at,
      account_row.last_error_code, account_row.connection_config
    from public.connected_accounts account_row
    where account_row.organization_id = org and account_row.provider_key = 'meta_ads'
      and account_row.deleted_at is null
      and (account_row.scope_mode = 'ALL_BRANCHES'
        or app_private.has_organization_wide_scope(org)
        or exists (select 1 from public.integration_branch_mappings mapping_row
          where mapping_row.connected_account_id = account_row.id and mapping_row.deleted_at is null
            and mapping_row.external_resource_type = 'CONNECTION_SCOPE'
            and app_private.can_access_branch(org, mapping_row.branch_id)))
  ), daily as (
    select metric_row.metric_date, sum(metric_row.spend_amount) as spend,
      sum(coalesce(metric_row.provider_leads, 0)) as leads
    from public.marketing_campaign_daily_metrics metric_row
    where metric_row.organization_id = org
      and metric_row.campaign_id in (select stat_campaign_id from stats)
      and metric_row.metric_date between period_from and period_to
    group by metric_row.metric_date
  )
  select jsonb_build_object(
    'from', period_from, 'to', period_to,
    'currency', coalesce((select min(currency_code) from stats), 'INR'),
    'connected', exists (select 1 from public.connected_accounts
      where organization_id = org and provider_key in ('meta_ads', 'google_ads') and deleted_at is null),
    'last_synced_at', (select max(last_sync_at) from public.connected_accounts
      where organization_id = org and provider_key = 'meta_ads' and deleted_at is null),
    'totals', jsonb_build_object(
      'spend', coalesce((select sum(stat_spend) from stats), 0),
      'impressions', coalesce((select sum(stat_impressions) from stats), 0),
      'clicks', coalesce((select sum(stat_clicks) from stats), 0),
      'link_clicks', coalesce((select sum(link_clicks) from stats), 0),
      'active_campaigns', (select count(*) from stats where status = 'ACTIVE'),
      'campaigns', (select count(*) from stats),
      'provider_leads', coalesce((select sum(provider_leads) from stats), 0),
      'crm_leads', coalesce((select sum(stat_leads) from stats), 0),
      'qualified', coalesce((select sum(stat_qualified) from stats), 0),
      'bookings', coalesce((select sum(stat_bookings) from stats), 0)),
    'campaigns', coalesce((select jsonb_agg(jsonb_build_object(
        'id', stat_campaign_id, 'name', name, 'platform', platform, 'status', status,
        'objective', provider_details->>'objective',
        'effective_status', provider_details->>'effective_status',
        'created_time', provider_details->>'created_time',
        'daily_budget', provider_details->'daily_budget',
        'lifetime_budget', provider_details->'lifetime_budget',
        'last_active', last_active, 'link_clicks', coalesce(link_clicks, 0),
        'spend', stat_spend, 'impressions', stat_impressions, 'clicks', stat_clicks,
        'provider_leads', coalesce(provider_leads, 0), 'crm_leads', stat_leads,
        'qualified', stat_qualified, 'bookings', stat_bookings)
        order by stat_spend desc) from (select * from stats order by stat_spend desc limit 20) top), '[]'::jsonb),
    'daily', coalesce((select jsonb_agg(jsonb_build_object('date', metric_date, 'spend', spend, 'leads', leads)
        order by metric_date) from daily), '[]'::jsonb),
    'accounts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', id, 'name', coalesce(connection_config->'account'->>'name', connection_config->>'account_name', display_name),
        'status', status, 'last_synced_at', last_sync_at, 'last_error_code', last_error_code,
        'currency', coalesce(connection_config->'account'->>'currency', connection_config->>'currency', 'INR'),
        'account_status', connection_config->'account'->'account_status',
        'amount_spent', connection_config->'account'->'amount_spent',
        'balance', connection_config->'account'->'balance',
        'spend_cap', connection_config->'account'->'spend_cap',
        'remaining_to_cap', case when coalesce((connection_config->'account'->>'spend_cap')::numeric, 0) > 0
          then greatest((connection_config->'account'->>'spend_cap')::numeric
            - coalesce((connection_config->'account'->>'amount_spent')::numeric, 0), 0) end,
        'is_prepay_account', connection_config->'account'->'is_prepay_account',
        'funding_display', connection_config->'account'->>'funding_display',
        'reach_30d', connection_config->'account'->'reach_30d')
        order by display_name) from accounts), '[]'::jsonb))
  into result;
  return result;
end;
$function$;

revoke all on function public.get_ad_performance(date, date, text) from public, anon;
grant execute on function public.get_ad_performance(date, date, text) to authenticated;
