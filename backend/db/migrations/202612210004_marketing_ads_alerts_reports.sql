-- Digital Marketing desk: Google Ads metrics, the quiet-source alert, approval reminders and
-- the desk's report files (owner plan 2026-12-17).
--
-- Google Ads: crm-worker claims each connected account once a day (or when someone presses
-- "Sync now"), reads the last 30 days of campaign metrics from the Google Ads API and writes them
-- through apply_google_ads_metrics, the same way Meta's are written. Failures are kept in
-- marketing_ad_syncs, never on the lead connection, so lead ingestion is not marked failing.
-- Quiet sources: every hour, a source that usually sends N leads a day to a branch and has sent
-- none for the set hours raises one alert a day; a new lead from it resolves the alert.
-- Reports: MKT_LEADS_BY_DAY, MKT_SOURCE_QUALITY, MKT_AD_SPEND, MKT_POSTS, MKT_BULK and
-- MKT_APPROVALS (Digital Marketing Manager only).

select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ------------------------------------------------------------------ Google Ads
-- Returns the Google Ads customer ids the connection chose (selected_assets, else its account id)
-- and the manager account to log in through, if any.
drop function if exists public.claim_due_google_ad_accounts(integer);
create or replace function public.claim_due_google_ad_accounts(target_limit integer default 10)
returns table(connection_id uuid, organization_id uuid, claimed_at timestamptz, customer_ids text[],
  login_customer_id text)
language plpgsql
security definer
set search_path = ''
as $$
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
      -- Once a day, or soon after someone asks; a claimed run has 20 minutes before another.
      and (sync_row.last_attempt_at is null
           or sync_row.last_attempt_at < now() - interval '24 hours'
           or (sync_row.sync_requested_at is not null and sync_row.sync_requested_at > sync_row.last_attempt_at))
      and (sync_row.last_attempt_at is null or sync_row.last_attempt_at < now() - interval '20 minutes')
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
$$;
revoke all on function public.claim_due_google_ad_accounts(integer) from public, anon, authenticated;
grant execute on function public.claim_due_google_ad_accounts(integer) to service_role;

-- target_rows: [{campaign_id, campaign_name, status, date, cost_micros, impressions, clicks, conversions}]
create or replace function public.apply_google_ads_metrics(target_organization_id uuid, target_connection_id uuid,
  target_rows jsonb, target_currency text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  connection_row public.connected_accounts%rowtype;
  single_branch uuid;
  campaign_count integer := 0;
  day_count integer := 0;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if jsonb_typeof(target_rows) <> 'array' or jsonb_array_length(target_rows) > 20000 then
    raise exception using errcode = '22023', message = 'INVALID_GOOGLE_ADS_METRICS';
  end if;
  select * into connection_row from public.connected_accounts
  where id = target_connection_id and organization_id = target_organization_id
    and provider_key = 'google_ads' and deleted_at is null
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'GOOGLE_ADS_CONNECTION_NOT_FOUND';
  end if;
  if connection_row.scope_mode = 'ONE_BRANCH' then
    select branch_id into single_branch from public.integration_branch_mappings
    where connected_account_id = connection_row.id and external_resource_type = 'CONNECTION_SCOPE'
      and deleted_at is null limit 1;
  end if;
  drop table if exists pg_temp.google_rows;
  create temp table google_rows on commit drop as
  select btrim(item ->> 'campaign_id') as campaign_id,
    regexp_replace(coalesce(item ->> 'customer_id', ''), '[^0-9]', '', 'g') as customer_id,
    left(btrim(coalesce(nullif(item ->> 'campaign_name', ''), 'Google campaign ' || (item ->> 'campaign_id'))), 180)
      as campaign_name,
    upper(coalesce(item ->> 'status', '')) as campaign_status,
    (item ->> 'date')::date as metric_date,
    round(greatest(coalesce((item ->> 'cost_micros')::numeric, 0), 0) / 1000000.0, 2) as spend,
    greatest(coalesce((item ->> 'impressions')::bigint, 0), 0) as impressions,
    greatest(coalesce((item ->> 'clicks')::bigint, 0), 0) as clicks,
    round(greatest(coalesce((item ->> 'conversions')::numeric, 0), 0), 2) as conversions
  from jsonb_array_elements(target_rows) item
  where coalesce(item ->> 'campaign_id', '') ~ '^[0-9]{1,40}$'
    and coalesce(item ->> 'date', '') ~ '^\d{4}-\d{2}-\d{2}$';

  insert into public.marketing_campaigns (organization_id, branch_id, connected_account_id, name, platform,
    canonical_source, external_campaign_id, status, currency_code, created_by)
  -- A customer chosen for exactly one branch puts its campaigns on that branch; one shared by
  -- selected or all branches leaves them organisation-wide (a campaign has one branch column).
  select distinct on (google_row.campaign_id) target_organization_id,
    coalesce((select case when count(distinct nullif(asset ->> 'branch_id', '')) = 1
                          then (array_agg(distinct nullif(asset ->> 'branch_id', '')))[1]::uuid end
              from jsonb_array_elements(coalesce(connection_row.connection_config -> 'selected_assets', '[]'::jsonb)) asset
              where asset ->> 'type' = 'GOOGLE_ADS_CUSTOMER'
                and regexp_replace(coalesce(asset ->> 'id', ''), '[^0-9]', '', 'g') = google_row.customer_id),
             single_branch),
    connection_row.id,
    case when char_length(google_row.campaign_name) >= 2 then google_row.campaign_name
         else 'Google campaign ' || google_row.campaign_id end,
    'GOOGLE_ADS', 'Google Ads', google_row.campaign_id,
    case google_row.campaign_status when 'PAUSED' then 'PAUSED' when 'REMOVED' then 'ARCHIVED' else 'ACTIVE' end,
    coalesce(nullif(upper(btrim(target_currency)), ''), nullif(connection_row.connection_config ->> 'currency', ''), 'INR'),
    connection_row.created_by
  from google_rows google_row
  order by google_row.campaign_id, google_row.metric_date desc
  on conflict (organization_id, connected_account_id, external_campaign_id)
    where connected_account_id is not null and external_campaign_id is not null and deleted_at is null
  do update set name = excluded.name, status = excluded.status, updated_at = now();
  get diagnostics campaign_count = row_count;

  insert into public.marketing_campaign_daily_metrics (organization_id, campaign_id, metric_date, spend_amount,
    impressions, clicks, conversions, data_source, recorded_by)
  select target_organization_id, campaign_row.id, google_row.metric_date, sum(google_row.spend),
    sum(google_row.impressions), least(sum(google_row.clicks), sum(google_row.impressions)), sum(google_row.conversions),
    'PROVIDER_SYNC', null
  from google_rows google_row
  join public.marketing_campaigns campaign_row
    on campaign_row.organization_id = target_organization_id
   and campaign_row.connected_account_id = connection_row.id
   and campaign_row.external_campaign_id = google_row.campaign_id
   and campaign_row.deleted_at is null
  group by campaign_row.id, google_row.metric_date
  on conflict (organization_id, campaign_id, metric_date) do update set
    spend_amount = excluded.spend_amount, impressions = excluded.impressions, clicks = excluded.clicks,
    conversions = excluded.conversions, data_source = 'PROVIDER_SYNC', updated_at = now();
  get diagnostics day_count = row_count;

  insert into public.marketing_ad_syncs (connected_account_id, organization_id, provider, last_attempt_at,
    last_synced_at, last_error_code)
  values (connection_row.id, target_organization_id, 'GOOGLE_ADS', now(), now(), null)
  on conflict (connected_account_id) do update set last_synced_at = now(), last_error_code = null, updated_at = now();
  return jsonb_build_object('campaigns', campaign_count, 'days', day_count);
end;
$$;
revoke all on function public.apply_google_ads_metrics(uuid, uuid, jsonb, text) from public, anon, authenticated;
grant execute on function public.apply_google_ads_metrics(uuid, uuid, jsonb, text) to service_role;

create or replace function public.record_google_ads_sync_failure(target_organization_id uuid,
  target_connection_id uuid, target_error_code text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  insert into public.marketing_ad_syncs (connected_account_id, organization_id, provider, last_attempt_at, last_error_code)
  select account_row.id, account_row.organization_id, 'GOOGLE_ADS', now(), left(coalesce(target_error_code, 'UNKNOWN'), 80)
  from public.connected_accounts account_row
  where account_row.id = target_connection_id and account_row.organization_id = target_organization_id
  on conflict (connected_account_id) do update set last_error_code = excluded.last_error_code,
    last_attempt_at = now(), updated_at = now();
end;
$$;
revoke all on function public.record_google_ads_sync_failure(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.record_google_ads_sync_failure(uuid, uuid, text) to service_role;

-- ------------------------------------------------------------------ quiet sources and reminders
-- Run hourly by crm-worker (minute.rs). Returns what it did, for the job log.
create or replace function public.run_marketing_source_alerts()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  resolved integer := 0;
  raised integer := 0;
  reminded integer := 0;
  quiet_row record;
  local_today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;

  -- A lead from the source after the alert closes it.
  update public.marketing_source_alerts alert_row set resolved_at = now()
  where alert_row.resolved_at is null and exists (
    select 1 from public.leads lead_row
    where lead_row.organization_id = alert_row.organization_id and lead_row.source = alert_row.source
      and lead_row.branch_id is not distinct from alert_row.branch_id
      and lead_row.created_at >= alert_row.created_at and lead_row.deleted_at is null);
  get diagnostics resolved = row_count;

  for quiet_row in
    with orgs as (
      select organization_row.id, coalesce(settings_row.quiet_source_hours, 24) as quiet_hours,
        coalesce(settings_row.quiet_source_min_daily, 3) as min_daily
      from public.organizations organization_row
      left join public.marketing_settings settings_row on settings_row.organization_id = organization_row.id
      where organization_row.status = 'ACTIVE' and coalesce(settings_row.quiet_source_alerts, true)
        and exists (select 1 from public.roles role_row
                    join public.user_role_assignments assignment_row on assignment_row.role_id = role_row.id
                     and assignment_row.active
                    where role_row.organization_id = organization_row.id
                      and role_row.role_key in ('digital_marketing_manager', 'digital_marketing_executive'))
    ), volume as (
      select lead_row.organization_id, lead_row.branch_id, lead_row.source,
        count(*) / 14.0 as average_daily, max(lead_row.created_at) as last_lead_at
      from public.leads lead_row
      join orgs on orgs.id = lead_row.organization_id
      where lead_row.deleted_at is null and lead_row.created_at >= now() - interval '14 days'
        and lead_row.source not in ('Manual', 'Walk-in', 'Other')
      group by lead_row.organization_id, lead_row.branch_id, lead_row.source
    )
    select volume.*, orgs.quiet_hours
    from volume join orgs on orgs.id = volume.organization_id
    where volume.average_daily >= orgs.min_daily
      and volume.last_lead_at < now() - make_interval(hours => orgs.quiet_hours)
  loop
    insert into public.marketing_source_alerts (organization_id, branch_id, source, alert_date, last_lead_at,
      average_daily, quiet_hours)
    values (quiet_row.organization_id, quiet_row.branch_id, quiet_row.source, local_today, quiet_row.last_lead_at,
      round(quiet_row.average_daily, 2), quiet_row.quiet_hours)
    on conflict do nothing;
    if found then
      raised := raised + 1;
      perform app_private.notify_marketing(quiet_row.organization_id,
        array(select app_private.marketing_desk_users(quiet_row.organization_id, quiet_row.branch_id, false)),
        'quiet_source', 'No ' || quiet_row.source || ' lead for ' || quiet_row.quiet_hours || ' hours',
        coalesce((select name || ': ' from public.branches where id = quiet_row.branch_id), '')
          || 'usually ' || round(quiet_row.average_daily, 1) || ' a day. Check the campaign or the connection.',
        'marketing_source_alert',
        (select id from public.marketing_source_alerts where organization_id = quiet_row.organization_id
           and branch_id is not distinct from quiet_row.branch_id and source = quiet_row.source
           and alert_date = local_today),
        'quiet:' || local_today);
    end if;
  end loop;

  -- Approvals waiting longer than the setting: remind the Managers again (once per wait).
  with due as (
    select approval_row.id, approval_row.organization_id, approval_row.branch_id, approval_row.title
    from public.marketing_approval_requests approval_row
    left join public.marketing_settings settings_row on settings_row.organization_id = approval_row.organization_id
    where approval_row.status = 'PENDING' and approval_row.reminded_at is null
      and approval_row.requested_at < now() - make_interval(hours => coalesce(settings_row.approval_reminder_hours, 4))
    for update of approval_row skip locked
  ), marked as (
    update public.marketing_approval_requests approval_row set reminded_at = now()
    from due where approval_row.id = due.id
    returning due.*
  )
  select count(*) into reminded from (
    select app_private.notify_marketing(marked.organization_id,
      array(select app_private.marketing_desk_users(marked.organization_id, marked.branch_id, true)),
      'approval_reminder', 'Still waiting for your approval', left(marked.title, 160),
      'marketing_approval', marked.id, 'reminder')
    from marked) notified;

  return jsonb_build_object('resolved', resolved, 'raised', raised, 'reminded', reminded);
end;
$$;
revoke all on function public.run_marketing_source_alerts() from public, anon, authenticated;
grant execute on function public.run_marketing_source_alerts() to service_role;

-- ------------------------------------------------------------------ reports
do $patch$
declare
  definition text;
begin
  select pg_get_constraintdef(oid) into definition from pg_constraint
  where conrelid = 'public.report_exports'::regclass and conname = 'report_exports_report_key_check';
  if position('MKT_LEADS_BY_DAY' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, $o$'ACCESSORY_TEAM'::text$o$), 1) <> 2 then
    raise exception 'report_exports_report_key_check anchor not found once';
  end if;
  definition := replace(definition, $o$'ACCESSORY_TEAM'::text$o$,
    $n$'ACCESSORY_TEAM'::text, 'MKT_LEADS_BY_DAY'::text, 'MKT_SOURCE_QUALITY'::text, 'MKT_AD_SPEND'::text, 'MKT_POSTS'::text, 'MKT_BULK'::text, 'MKT_APPROVALS'::text$n$);
  alter table public.report_exports drop constraint report_exports_report_key_check;
  execute 'alter table public.report_exports add constraint report_exports_report_key_check ' || definition;
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.admin_report_permission(text)'::regprocedure);
  old_text text := $o$    when 'ACCESSORY_TEAM' then array['accessories.manage']$o$;
  new_text text := $n$    when 'ACCESSORY_TEAM' then array['accessories.manage']
    when 'MKT_LEADS_BY_DAY' then array['marketing.view']
    when 'MKT_SOURCE_QUALITY' then array['marketing.view']
    when 'MKT_AD_SPEND' then array['marketing.view']
    when 'MKT_POSTS' then array['marketing.view']
    when 'MKT_BULK' then array['marketing.view']
    when 'MKT_APPROVALS' then array['marketing.manage']$n$;
begin
  if position('MKT_LEADS_BY_DAY' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'admin_report_permission anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.request_report_export(text,uuid,uuid,text,date,date)'::regprocedure);
  edits text[][] := array[
    array[$o$      'ACCESSORY_RETURNS', 'ACCESSORY_TEAM') then$o$,
          $n$      'ACCESSORY_RETURNS', 'ACCESSORY_TEAM', 'MKT_LEADS_BY_DAY', 'MKT_SOURCE_QUALITY', 'MKT_AD_SPEND',
      'MKT_POSTS', 'MKT_BULK', 'MKT_APPROVALS') then$n$],
    array[$o$ and normalized_key not like 'ACCESSORY\_%' then$o$,
          $n$ and normalized_key not like 'ACCESSORY\_%' and normalized_key not like 'MKT\_%' then$n$],
    array[$o$  if normalized_key = 'ACCESSORY_TEAM' and not app_private.is_accessories_lead(current_organization_id) then$o$,
          $n$  if normalized_key = 'MKT_APPROVALS' and not app_private.is_marketing_lead(current_organization_id) then
    raise exception using errcode = '42501', message = 'REPORT_EXPORT_PERMISSION_REQUIRED';
  end if;
  if normalized_key = 'ACCESSORY_TEAM' and not app_private.is_accessories_lead(current_organization_id) then$n$]];
  edit text[];
begin
  if position('MKT_APPROVALS' in definition) > 0 then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if array_length(string_to_array(definition, edit[1]), 1) <> 2 then
      raise exception 'request_report_export anchor not found once: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  execute definition;
end;
$patch$;

create or replace function app_private.marketing_report_rows(export_row public.report_exports)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := export_row.organization_id;
  scope_branch_ids uuid[] := app_private.report_branch_ids(export_row.organization_id, export_row.requested_by, export_row.branch_id);
  from_date date := coalesce(export_row.period_from, date_trunc('month', now() at time zone 'Asia/Kolkata')::date);
  to_date date := coalesce(export_row.period_to, (now() at time zone 'Asia/Kolkata')::date);
  period_start timestamptz := from_date::timestamp at time zone 'Asia/Kolkata';
  period_end timestamptz := (to_date + 1)::timestamp at time zone 'Asia/Kolkata';
  result jsonb;
begin
  case export_row.report_key
  when 'MKT_LEADS_BY_DAY' then
    select coalesce(jsonb_agg(item order by item ->> 'date' desc, item ->> 'source'), '[]'::jsonb) into result from (
      select jsonb_build_object('date', (lead_row.created_at at time zone 'Asia/Kolkata')::date,
        'source', lead_row.source, 'branch', branch_row.name, 'leads', count(*),
        'contacted', count(*) filter (where lead_row.first_contacted_at is not null),
        'qualified', count(*) filter (where lead_row.lifecycle_status in ('Qualified', 'Appointment Scheduled', 'Transferred to Sales')),
        'lost', count(*) filter (where lead_row.lifecycle_status = 'Lost')) as item
      from public.leads lead_row
      left join public.branches branch_row on branch_row.id = lead_row.branch_id
      where lead_row.organization_id = organization and lead_row.deleted_at is null
        and lead_row.branch_id = any(scope_branch_ids)
        and lead_row.created_at >= period_start and lead_row.created_at < period_end
      group by (lead_row.created_at at time zone 'Asia/Kolkata')::date, lead_row.source, branch_row.name
      limit 10000) rows;
  when 'MKT_SOURCE_QUALITY' then
    select coalesce(jsonb_agg(item order by (item ->> 'leads')::int desc), '[]'::jsonb) into result from (
      select jsonb_build_object('source', marks.source, 'leads', count(*),
        'contacted', count(*) filter (where marks.contacted),
        'qualified', count(*) filter (where marks.qualified or marks.booking),
        'test_drives', count(*) filter (where marks.test_drive),
        'quotations', count(*) filter (where marks.quotation),
        'bookings', count(*) filter (where marks.booking),
        'lost', count(*) filter (where marks.lost),
        'conversion_pct', round(count(*) filter (where marks.booking) * 100.0 / nullif(count(*), 0), 1),
        'duplicates', count(*) filter (where marks.duplicate)) as item
      from (select lead_row.source,
              lead_row.first_contacted_at is not null or lead_row.lifecycle_status <> 'New' as contacted,
              lead_row.lifecycle_status in ('Qualified', 'Appointment Scheduled', 'Transferred to Sales') as qualified,
              lead_row.lifecycle_status = 'Lost' as lost, lead_row.duplicate_of_lead_id is not null as duplicate,
              exists (select 1 from public.test_drives drive_row where drive_row.lead_id = lead_row.id) as test_drive,
              exists (select 1 from public.quotations quotation_row where quotation_row.lead_id = lead_row.id
                      and quotation_row.deleted_at is null) as quotation,
              exists (select 1 from public.bookings booking_row where booking_row.lead_id = lead_row.id
                      and booking_row.deleted_at is null) as booking
            from public.leads lead_row
            where lead_row.organization_id = organization and lead_row.deleted_at is null
              and lead_row.branch_id = any(scope_branch_ids)
              and lead_row.created_at >= period_start and lead_row.created_at < period_end) marks
      group by marks.source) rows;
  when 'MKT_AD_SPEND' then
    select coalesce(jsonb_agg(item order by item ->> 'date' desc, item ->> 'campaign'), '[]'::jsonb) into result from (
      select jsonb_build_object('date', metric_row.metric_date,
        'platform', case campaign_row.platform when 'META' then 'Meta' when 'GOOGLE_ADS' then 'Google Ads'
                    else campaign_row.platform end,
        'campaign', campaign_row.name, 'branch', branch_row.name, 'spend', metric_row.spend_amount,
        'currency', campaign_row.currency_code, 'impressions', metric_row.impressions, 'clicks', metric_row.clicks,
        'provider_leads', metric_row.provider_leads, 'conversions', metric_row.conversions,
        'source', case metric_row.data_source when 'PROVIDER_SYNC' then 'Synced' else 'Typed in' end) as item
      from public.marketing_campaign_daily_metrics metric_row
      join public.marketing_campaigns campaign_row on campaign_row.id = metric_row.campaign_id
      left join public.branches branch_row on branch_row.id = campaign_row.branch_id
      where metric_row.organization_id = organization and campaign_row.deleted_at is null
        and (campaign_row.branch_id is null or campaign_row.branch_id = any(scope_branch_ids))
        and metric_row.metric_date between from_date and to_date
      limit 10000) rows;
  when 'MKT_POSTS' then
    select coalesce(jsonb_agg(item order by item ->> 'date' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('date', (coalesce(post_row.published_at, post_row.scheduled_for, post_row.created_at)
                                         at time zone 'Asia/Kolkata')::date,
        'post', coalesce(group_row.title, left(post_row.content, 80)), 'platform', post_row.platform,
        'status', initcap(replace(lower(post_row.status), '_', ' ')), 'branch', branch_row.name,
        'written_by', (select full_name from public.profiles where id = post_row.created_by),
        'approved_by', (select full_name from public.profiles where id = post_row.approved_by),
        'likes', (post_row.metrics ->> 'likes')::numeric, 'comments', (post_row.metrics ->> 'comments')::numeric,
        'shares', (post_row.metrics ->> 'shares')::numeric, 'views', (post_row.metrics ->> 'views')::numeric,
        'clicks', (post_row.metrics ->> 'clicks')::numeric, 'error', post_row.safe_error_code) as item
      from public.social_posts post_row
      left join public.social_post_groups group_row on group_row.id = post_row.group_id
      left join public.branches branch_row on branch_row.id = post_row.branch_id
      where post_row.organization_id = organization and post_row.deleted_at is null
        and (post_row.branch_id is null or post_row.branch_id = any(scope_branch_ids))
        and coalesce(post_row.published_at, post_row.scheduled_for, post_row.created_at) >= period_start
        and coalesce(post_row.published_at, post_row.scheduled_for, post_row.created_at) < period_end
      limit 10000) rows;
  when 'MKT_BULK' then
    select coalesce(jsonb_agg(item order by item ->> 'created' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('created', (bulk_row.created_at at time zone 'Asia/Kolkata')::date,
        'campaign', bulk_row.name, 'channel', bulk_row.channel,
        'status', initcap(replace(lower(bulk_row.status), '_', ' ')), 'branch', branch_row.name,
        'send_at', bulk_row.scheduled_for, 'people', bulk_row.recipient_count,
        'sent', (select count(*) from public.bulk_campaign_recipients r where r.campaign_id = bulk_row.id and r.status = 'SENT'),
        'failed', (select count(*) from public.bulk_campaign_recipients r where r.campaign_id = bulk_row.id and r.status = 'FAILED'),
        'not_sent_dormant', (select count(*) from public.bulk_campaign_recipients r where r.campaign_id = bulk_row.id
                             and r.safe_error_code = 'LEAD_IS_DORMANT'),
        'created_by', (select full_name from public.profiles where id = bulk_row.created_by),
        'approved_by', (select full_name from public.profiles where id = bulk_row.approved_by)) as item
      from public.bulk_campaigns bulk_row
      left join public.branches branch_row on branch_row.id = bulk_row.branch_id
      where bulk_row.organization_id = organization and bulk_row.deleted_at is null
        and (bulk_row.branch_id is null or bulk_row.branch_id = any(scope_branch_ids))
        and bulk_row.created_at >= period_start and bulk_row.created_at < period_end
      limit 10000) rows;
  when 'MKT_APPROVALS' then
    select coalesce(jsonb_agg(item order by item ->> 'asked' desc), '[]'::jsonb) into result from (
      select jsonb_build_object('asked', approval_row.requested_at, 'kind', initcap(replace(lower(approval_row.kind), '_', ' ')),
        'item', approval_row.title, 'asked_by', requester.full_name,
        'status', initcap(lower(approval_row.status)), 'decided_by', decider.full_name,
        'decided_at', approval_row.decided_at,
        'hours_waited', round((extract(epoch from coalesce(approval_row.decided_at, now()) - approval_row.requested_at) / 3600)::numeric, 1),
        'note', approval_row.decision_note) as item
      from public.marketing_approval_requests approval_row
      join public.profiles requester on requester.id = approval_row.requested_by
      left join public.profiles decider on decider.id = approval_row.decided_by
      where approval_row.organization_id = organization
        and (approval_row.branch_id is null or approval_row.branch_id = any(scope_branch_ids))
        and approval_row.requested_at >= period_start and approval_row.requested_at < period_end
      limit 10000) rows;
  else
    result := '[]'::jsonb;
  end case;
  return result;
end;
$$;
revoke all on function app_private.marketing_report_rows(public.report_exports) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_report_export_payload(uuid)'::regprocedure);
  old_text text := $o$  elsif export_row.report_key like 'ACCESSORY\_%' then$o$;
  new_text text := $n$  elsif export_row.report_key like 'MKT\_%' then
    result := app_private.marketing_report_rows(export_row);
  elsif export_row.report_key like 'ACCESSORY\_%' then$n$;
begin
  if position('marketing_report_rows' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_report_export_payload anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
