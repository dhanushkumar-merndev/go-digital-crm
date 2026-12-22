-- Meta ad account KPIs (migration 202612110001). Rolled back; run locally:
--   docker exec -i gdm-local-db-1 psql -X -U postgres -q < tests/sql/meta-ads-insights.sql
begin;
create function pg_temp.expect(ok boolean, label text) returns void language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
end;
$$;
-- Access checks need a real session row (rolled back with the test).
create function pg_temp.act_as(user_id uuid) returns void language plpgsql as $$
declare session uuid := gen_random_uuid();
begin
  insert into auth.sessions (id, user_id, created_at, updated_at, aal)
  values (session, user_id, now(), now(), 'aal2'::auth.aal_level);
  perform set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', session)::text, true);
end;
$$;
create function pg_temp.as_service() returns void language sql as $$
  select set_config('request.jwt.claims', '{"role":"service_role"}', true);
$$;

create temp table ctx as
select organization_row.id as org,
  (select profile_row.id from public.profiles profile_row
   join public.user_role_assignments assignment_row on assignment_row.user_id = profile_row.id and assignment_row.active
   join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'client_admin'
   where profile_row.organization_id = organization_row.id and profile_row.active order by profile_row.email limit 1) as admin,
  (select profile_row.id from public.profiles profile_row
   join public.user_role_assignments assignment_row on assignment_row.user_id = profile_row.id and assignment_row.active
   join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'showroom_manager'
   where profile_row.organization_id = organization_row.id and profile_row.active order by profile_row.email limit 1) as gm,
  (select profile_row.id from public.profiles profile_row
   join public.user_role_assignments assignment_row on assignment_row.user_id = profile_row.id and assignment_row.active
   join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'telecaller_bdc'
   where profile_row.organization_id = organization_row.id and profile_row.active order by profile_row.email limit 1) as telecaller,
  null::uuid as connection
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx where admin is not null and gm is not null) = 1,
  'demo organization, Client Admin and Sales Manager exist');

-- Save: only the backend role may.
select pg_temp.as_service();
update ctx set connection = (public.save_meta_ads_integration_connection(
  (select org from ctx), (select admin from ctx), null, 'Kun Skoda ads', 'ALL_BRANCHES', '{}'::uuid[],
  '\x00'::bytea, now(), '1234567890', 'Kun Skoda - Kun Group', 'INR', 'Asia/Kolkata', gen_random_uuid()
)->>'connection_id')::uuid;
select pg_temp.expect((select provider_key = 'meta_ads' and external_account_id = 'act_1234567890'
    and connection_config->>'connection_type' = 'META_ADS'
  from public.connected_accounts where id = (select connection from ctx)),
  'the connection is saved as meta_ads with its ad account');
do $$
begin
  perform public.save_meta_ads_integration_connection(
    (select org from ctx), (select admin from ctx), null, 'Duplicate', 'ALL_BRANCHES', '{}'::uuid[],
    '\x00'::bytea, now(), '1234567890', null, 'INR', null, gen_random_uuid());
  raise exception 'FAILED: the same ad account was connected twice';
exception when others then
  if position('META_AD_ACCOUNT_ALREADY_CONNECTED' in sqlerrm) = 0 then raise; end if;
end
$$;

-- Claim: a new connection is due at once, and a claimed one is not handed out twice.
select pg_temp.expect(exists (select 1 from public.claim_due_meta_ad_accounts(50)
    where connection_id = (select connection from ctx)), 'a new connection is due for a sync');
select pg_temp.expect(not exists (select 1 from public.claim_due_meta_ad_accounts(50)
    where connection_id = (select connection from ctx)), 'a claimed connection is not claimed again');

-- A manual entry on a day Meta later reports is replaced by Meta's numbers.
select public.apply_meta_ad_insights((select org from ctx), (select connection from ctx),
  jsonb_build_array(
    jsonb_build_object('campaign_id', '120200001', 'campaign_name', 'Kushaq leads', 'date', current_date - 2,
      'spend', '1000.50', 'impressions', '20000', 'clicks', '400', 'link_clicks', '350', 'reach', '15000', 'leads', '20'),
    jsonb_build_object('campaign_id', '120200001', 'campaign_name', 'Kushaq leads', 'date', current_date - 1,
      'spend', '800', 'impressions', '15000', 'clicks', '300', 'link_clicks', '260', 'reach', '11000', 'leads', '16'),
    jsonb_build_object('campaign_id', '120200002', 'campaign_name', 'Slavia awareness', 'date', current_date - 1,
      'spend', '500', 'impressions', '50000', 'clicks', '200', 'link_clicks', '150', 'reach', '40000', 'leads', '0')),
  jsonb_build_array(
    jsonb_build_object('id', '120200001', 'name', 'Kushaq leads', 'objective', 'OUTCOME_LEADS',
      'effective_status', 'ACTIVE', 'created_time', '2026-11-20T10:00:00+0530', 'daily_budget', '1500'),
    jsonb_build_object('id', '120200002', 'name', 'Slavia awareness', 'objective', 'OUTCOME_AWARENESS',
      'effective_status', 'PAUSED'),
    -- A campaign with no spend in the window still appears with its status.
    jsonb_build_object('id', '120200003', 'name', 'Kylaq launch', 'effective_status', 'ARCHIVED')),
  jsonb_build_object('name', 'Kun Skoda - Kun Group', 'currency', 'INR', 'account_status', 1,
    'amount_spent', '250000.00', 'balance', '0', 'spend_cap', '300000', 'is_prepay_account', true,
    'funding_display', 'Available balance (₹12,345.67 INR)', 'reach_30d', '42000'));

select pg_temp.expect((select count(*) from public.marketing_campaigns
    where connected_account_id = (select connection from ctx)) = 3, 'three campaigns are created');
select pg_temp.expect((select status from public.marketing_campaigns
    where connected_account_id = (select connection from ctx) and external_campaign_id = '120200002') = 'PAUSED',
  'Meta delivery status maps to the CRM status');
select pg_temp.expect((select count(*) from public.marketing_campaign_daily_metrics metric_row
    join public.marketing_campaigns campaign_row on campaign_row.id = metric_row.campaign_id
    where campaign_row.connected_account_id = (select connection from ctx)) = 3, 'three daily rows are stored');

-- The same sync again changes numbers in place.
select public.apply_meta_ad_insights((select org from ctx), (select connection from ctx),
  jsonb_build_array(jsonb_build_object('campaign_id', '120200001', 'campaign_name', 'Kushaq leads',
    'date', current_date - 1, 'spend', '900', 'impressions', '16000', 'clicks', '320', 'leads', '18')),
  '[]'::jsonb, '{}'::jsonb);
select pg_temp.expect((select count(*) from public.marketing_campaign_daily_metrics metric_row
    join public.marketing_campaigns campaign_row on campaign_row.id = metric_row.campaign_id
    where campaign_row.connected_account_id = (select connection from ctx)) = 3, 'a repeated sync adds no rows');
select pg_temp.expect((select metric_row.spend_amount from public.marketing_campaign_daily_metrics metric_row
    join public.marketing_campaigns campaign_row on campaign_row.id = metric_row.campaign_id
    where campaign_row.external_campaign_id = '120200001' and metric_row.metric_date = current_date - 1
      and campaign_row.connected_account_id = (select connection from ctx)) = 900,
  'a repeated sync updates the day in place');
select pg_temp.expect((select connection_config->'account'->>'funding_display' from public.connected_accounts
    where id = (select connection from ctx)) like 'Available balance%',
  'an empty account payload keeps the stored funds');

-- A failed sync is recorded and, when it needs the admin, stops the connection.
select public.record_meta_ads_sync_failure((select org from ctx), (select connection from ctx), 'META_ADS_TOKEN_INVALID', true);
select pg_temp.expect((select status = 'ERROR' and last_error_code = 'META_ADS_TOKEN_INVALID'
    from public.connected_accounts where id = (select connection from ctx)), 'a refused token stops the connection');
update public.connected_accounts set status = 'CONNECTED' where id = (select connection from ctx);

-- The Sales Manager (report.view) reads the numbers; nobody without report.view or
-- marketing.view does. (GM and Business Owner need a real MFA session, so a test session
-- cannot stand in for them.)
grant select on ctx to authenticated;
select pg_temp.act_as((select gm from ctx));
set local role authenticated;
create temp table summary as select public.get_ad_performance(current_date - 6, current_date, 'Asia/Kolkata') as r;
reset role;
select pg_temp.expect((select (r->'totals'->>'spend')::numeric from summary) >= 2400.50,
  'the Sales Manager sees the synced spend');
select pg_temp.expect(exists (select 1 from summary, jsonb_array_elements(r->'campaigns') item
    where item->>'name' = 'Kushaq leads' and item->>'objective' = 'OUTCOME_LEADS'
      and (item->>'provider_leads')::int = 38), 'campaign rows carry objective and Meta leads');
select pg_temp.expect(exists (select 1 from summary, jsonb_array_elements(r->'accounts') item
    where (item->>'remaining_to_cap')::numeric = 50000 and item->>'funding_display' like 'Available balance%'),
  'the account shows funds and what is left before the spending limit');

select pg_temp.act_as((select telecaller from ctx));
set local role authenticated;
do $$
begin
  perform public.get_ad_performance(null, null, 'Asia/Kolkata');
  raise exception 'FAILED: a Telecaller read ad performance';
exception when others then
  if position('PERMISSION_DENIED' in sqlerrm) = 0 then raise; end if;
end
$$;
reset role;

do $$ begin raise notice 'meta ads insights: all passed'; end $$;
-- Sync now is followed for Meta, and a failing account is not tried every minute (202612230016).
select pg_temp.as_service();
update public.connected_accounts set status = 'CONNECTED', last_sync_at = now(), last_error_code = null,
  connection_config = connection_config - 'sync_claimed_at' where id = (select connection from ctx);
delete from public.marketing_ad_syncs where connected_account_id = (select connection from ctx);
select pg_temp.expect(not exists (select 1 from public.claim_due_meta_ad_accounts(50)
  where connection_id = (select connection from ctx)), 'a fresh account is not read again');
insert into public.marketing_ad_syncs (connected_account_id, organization_id, provider, sync_requested_at)
select connection, org, 'META', clock_timestamp() from ctx;
select pg_temp.expect(exists (select 1 from public.claim_due_meta_ad_accounts(50)
  where connection_id = (select connection from ctx)), 'Sync now starts a read');
select public.record_meta_ads_sync_failure(org, connection, 'META_ADS_UNREACHABLE', false) from ctx;
update public.connected_accounts set last_sync_at = now() - interval '4 hours', updated_at = now() - interval '1 day'
where id = (select connection from ctx);
update public.marketing_ad_syncs set sync_requested_at = null where connected_account_id = (select connection from ctx);
select pg_temp.expect(not exists (select 1 from public.claim_due_meta_ad_accounts(50)
  where connection_id = (select connection from ctx)), 'a failed read waits before the next try');
update public.marketing_ad_syncs set last_attempt_at = now() - interval '31 minutes'
where connected_account_id = (select connection from ctx);
select pg_temp.expect(exists (select 1 from public.claim_due_meta_ad_accounts(50)
  where connection_id = (select connection from ctx)), 'and is tried again after half an hour');
rollback;
